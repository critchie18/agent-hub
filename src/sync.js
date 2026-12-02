import { HubError } from './errors.js';
import { toDate } from './time.js';
import { phaseOf, PHASES, approvalReason } from './store.js';
import { PHASE_LABEL, taskMarker, EVENT_MARKER, TASK_MARKER_RE } from './github.js';

/**
 * Keeps a project's tasks and its GitHub issues in step.
 *
 *   hub -> GitHub: every task has an issue ("AH-0042: title", phase and priority labels);
 *                  what happens to the task is posted as comments; done/cancelled closes it,
 *                  moving it back reopens it.
 *   GitHub -> hub: a new issue becomes a task; closing or reopening an issue on GitHub
 *                  closes or reopens the task (GitHub is authoritative for that); people's
 *                  comments are added to the task's history.
 *
 * The link is the hidden marker in the issue body (and the issue number saved on the task),
 * never a guess from IDs mentioned in the text.
 */

const CLOSED = ['done', 'cancelled'];
const toMs = (d) => toDate(d)?.getTime() ?? 0;
const OVERLAP_MS = 5 * 60e3; // re-read a few minutes back, in case computers' clocks differ
const POSTED_ACTIONS = new Set(['created', 'phase', 'note', 'link', 'review', 'review-requested', 'handoff', 'done', 'took-over', 'released']);

function issueTitle(t) {
  return `${t.id}: ${t.title}`;
}

function issueBody(t) {
  return [
    t.details || '_(no details yet)_',
    '',
    '---',
    `Agent Hub task **${t.id}** in project \`${t.project}\`. Phases, roles and history are kept by Agent Hub; ` +
      'what happens to the task is posted here as comments. Closing or reopening this issue closes or reopens the task.',
    taskMarker(t.id),
  ].join('\n');
}

function labelsFor(t) {
  return ['agent-hub', PHASE_LABEL(phaseOf(t)), `P${t.priority ?? 2}`, ...(t.review ? ['needs review'] : [])];
}

function describe(e) {
  const who = `**${e.agent || 'someone'}**${e.role ? ` (${e.role})` : ''}`;
  const note = e.note ? `: ${e.note}` : '';
  switch (e.action) {
    case 'created': return `${who} created this task (phase \`${e.to}\`)`;
    case 'phase': return `${who} moved it \`${e.from}\` → \`${e.to}\`${note}`;
    case 'review': return `${who} reviewed the \`${e.from}\` work: **${{ pass: 'PASS', changes: 'PASS WITH CHANGES', fail: 'FAIL' }[e.verdict] || String(e.verdict || '').toUpperCase()}**${note}`;
    case 'review-requested': return `${who} asked for a review of the \`${e.from}\` work (then \`${e.to}\`)${note}`;
    case 'done': return `${who} finished it${note}`;
    case 'handoff': return `${who} handed it off${note}`;
    case 'took-over': return `${who} took it over${note}`;
    case 'released': return `${who} put it back in the queue`;
    case 'link': return `${who} linked ${e.note}`;
    default: return `${who} noted${note}`;
  }
}

/** The project's linked repository, or null. */
export async function repoFor(hub, project) {
  const p = await hub.getProject(project);
  return p?.github?.repo || null;
}

export async function linkProject(hub, project, repo) {
  // mergeFields replaces the whole github entry, so linking a different repository starts afresh.
  await hub.col('projects').doc(project).set({ name: project, github: { repo, linkedAt: hub.now() } }, { mergeFields: ['name', 'github'] });
}

export async function unlinkProject(hub, project) {
  const p = await hub.getProject(project);
  if (!p?.github) return false;
  await hub.col('projects').doc(project).update({ github: null });
  return true;
}

const CREATE_LOCK_MS = 2 * 60e3;

/**
 * Brings one task's issue up to date: creates it if needed, sets labels and open/closed,
 * and posts any history not posted yet. On failure the task is marked to retry later.
 * Two AIs updating the same task at once can't create two issues or post the same history twice.
 */
export async function pushTask(hub, gh, taskId, repo = null) {
  let t = await hub.getTask(taskId);
  repo = repo || (await repoFor(hub, t.project));
  if (!repo) return null;
  const ref = hub.col('tasks').doc(t.id);
  const markDirty = () => ref.update({ githubDirty: true }).catch(() => {});
  try {
    await gh.ensureLabels(repo);
    let issue = t.github?.issue && t.github.repo === repo ? t.github : null;
    if (!issue) {
      // Take a short lock so only one computer creates the issue.
      const me = `${process.pid}-${Math.random().toString(36).slice(2)}`;
      const got = await hub.db.runTransaction(async (tx) => {
        const cur = (await tx.get(ref)).data();
        if (cur.github?.issue && cur.github.repo === repo) return { issue: cur.github };
        const lock = cur.githubCreating;
        if (lock && lock.by !== me && hub.now().getTime() - toMs(lock.at) < CREATE_LOCK_MS) return { busy: true };
        tx.update(ref, { githubCreating: { by: me, at: hub.now() } });
        return { mine: true };
      });
      if (got.busy) throw new HubError('another computer is creating its GitHub issue right now');
      if (got.issue) issue = got.issue;
      else {
        const r = await gh.createIssue(repo, { title: issueTitle(t), body: issueBody(t), labels: labelsFor(t) });
        issue = { repo, issue: r.number, url: r.url, postedThrough: null, state: 'open', labels: labelsFor(t).join(',') };
        await ref.update({ github: issue, githubCreating: null });
      }
    }
    t = await hub.getTask(t.id);
    const closed = CLOSED.includes(phaseOf(t));
    const state = closed ? 'closed' : 'open';
    const labels = labelsFor(t).join(',');
    if (issue.state !== state || issue.labels !== labels) {
      await gh.updateIssue(repo, issue.issue, {
        labels: labelsFor(t),
        state,
        ...(closed ? { state_reason: phaseOf(t) === 'cancelled' ? 'not_planned' : 'completed' } : {}),
      });
      await ref.update({ 'github.state': state, 'github.labels': labels });
    }
    // Post the history GitHub hasn't seen (not what came from GitHub itself). The
    // "posted through" mark moves first, so a second computer doesn't post the same lines.
    const events = await hub.taskEvents(t.id);
    const claim = await hub.db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data().github || issue;
      const through = cur.postedThrough || null;
      const fresh = events.filter((e) => !through || e.id > through);
      if (!fresh.length) return { fresh, through };
      tx.update(ref, { 'github.postedThrough': fresh[fresh.length - 1].id });
      return { fresh, through };
    });
    const lines = claim.fresh.filter((e) => POSTED_ACTIONS.has(e.action) && e.agent !== 'github').map((e) => `- ${describe(e)}`);
    if (lines.length) {
      try {
        await gh.comment(repo, issue.issue, `${lines.join('\n')}\n\n${EVENT_MARKER}`);
      } catch (e) {
        await ref.update({ 'github.postedThrough': claim.through });
        throw e;
      }
    }
    await ref.update({ githubDirty: false });
    return (await hub.getTask(t.id)).github;
  } catch (e) {
    await markDirty();
    throw e;
  }
}

/** Pushes several tasks; returns warnings instead of throwing (a hub command never fails because of GitHub). */
export async function pushTasks(hub, gh, taskIds) {
  const warnings = [];
  for (const id of [...new Set(taskIds.filter(Boolean))]) {
    try {
      await pushTask(hub, gh, id);
    } catch (e) {
      warnings.push(`GitHub not updated for ${id} (it will be retried by  hub github sync): ${e.message}`);
    }
  }
  return warnings;
}

/**
 * Applies GitHub's side to the hub: new issues become tasks, closures/reopenings are applied,
 * people's comments are added to task history. Then pushes tasks that need it.
 * Returns a summary.
 */
export async function syncProject(hub, gh, project, { importIssues = true } = {}) {
  const proj = await hub.getProject(project);
  const link = proj?.github;
  const repo = link?.repo;
  if (!repo) throw new HubError(`Project "${project}" isn't linked to GitHub. Link it:  hub github link <owner/repo>`);
  const startedAt = hub.now();
  const since = link.pulledAt ? new Date(toMs(link.pulledAt) - OVERLAP_MS).toISOString() : null;
  const summary = { repo, imported: [], closed: [], reopened: [], comments: 0, pushed: 0, warnings: [] };
  const touched = new Set();

  const all = async () => (await hub.col('tasks').where('project', '==', project).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
  const tasks = await all();
  const byIssue = new Map(tasks.filter((t) => t.github?.repo === repo && t.github?.issue).map((t) => [t.github.issue, t]));
  const byId = new Map(tasks.map((t) => [t.id, t]));

  for (const issue of await gh.issuesSince(repo, since)) {
    let task = byIssue.get(issue.number);
    if (!task) {
      const marked = (issue.body || '').match(TASK_MARKER_RE);
      if (marked && byId.has(marked[1]) && !byId.get(marked[1]).github?.issue) {
        task = byId.get(marked[1]);
        await hub.col('tasks').doc(task.id).update({ github: { repo, issue: issue.number, url: issue.html_url, postedThrough: null } });
        task = { ...task, github: { repo, issue: issue.number } };
        touched.add(task.id);
      }
    }
    if (!task) {
      if (issue.state !== 'open' || !importIssues) continue;
      const created = await hub.addTask({
        title: issue.title, details: String(issue.body || '').slice(0, 8000), project, agent: 'github', role: 'person', phase: 'planning',
      });
      const ref = hub.col('tasks').doc(created.id);
      await ref.update({ github: { repo, issue: issue.number, url: issue.html_url, postedThrough: null, commentsThrough: 0 } });
      await hub.logEvent(ref, { agent: 'github', role: 'person', action: 'note', note: `from issue #${issue.number}, opened by @${issue.user?.login || 'someone'}` });
      await gh.comment(repo, issue.number, `Tracked in Agent Hub as **${created.id}**.\n\n${taskMarker(created.id)}\n${EVENT_MARKER}`);
      summary.imported.push(`${created.id} (#${issue.number})`);
      task = { ...created, github: { repo, issue: issue.number, commentsThrough: 0 } };
      byIssue.set(issue.number, task);
      touched.add(created.id);
    }
    // GitHub is authoritative for closing and reopening, unless the hub has a change it hasn't sent yet.
    const phase = phaseOf(task);
    if (!task.githubDirty) {
      if (issue.state === 'closed' && !CLOSED.includes(phase)) {
        const to = ['not_planned', 'duplicate'].includes(issue.state_reason) ? 'cancelled' : 'done';
        // A person closed it, so it closes (review gates are for the AIs' work).
        await hub.setPhase({ taskId: task.id, phase: to, agent: 'github', role: 'person', note: `issue #${issue.number} closed on GitHub`, force: true });
        summary.closed.push(task.id);
        touched.add(task.id);
      } else if (issue.state === 'open' && CLOSED.includes(phase)) {
        const back = [...PHASES].reverse().find((p) => !CLOSED.includes(p) && task.workedBy?.[p]) || 'dev';
        await hub.setPhase({ taskId: task.id, phase: back, agent: 'github', role: 'person', note: `issue #${issue.number} reopened on GitHub` });
        if (!approvalReason(task)) {
          await hub.col('tasks').doc(task.id).update({ githubNeedsApproval: 'reopened', approvedBy: null, approvedAt: null });
          task = { ...task, githubNeedsApproval: 'reopened', approvedBy: null, approvedAt: null };
        }
        summary.reopened.push(task.id);
        touched.add(task.id);
      }
    }
    // People's comments (not the ones the hub posted) go into the task's history, once each.
    if (issue.comments > 0) {
      const through = task.github?.commentsThrough || 0;
      let max = through;
      let added = 0;
      const ref = hub.col('tasks').doc(task.id);
      for (const c of await gh.commentsSince(repo, issue.number, since)) {
        if (c.id <= through) continue;
        max = Math.max(max, c.id);
        if (String(c.body || '').includes(EVENT_MARKER)) continue;
        await hub.logEvent(ref, {
          agent: 'github', role: 'person', action: 'note', note: `@${c.user?.login || 'someone'} on GitHub: ${String(c.body || '').slice(0, 2000)}`,
        });
        added++;
        summary.comments++;
      }
      if (max > through) {
        const update = { 'github.commentsThrough': max };
        // External text from GitHub waits for a person's approval before the hub starts an AI on it.
        if (added > 0 && !approvalReason(task)) {
          Object.assign(update, { githubNeedsApproval: 'comment', approvedBy: null, approvedAt: null });
          task = { ...task, githubNeedsApproval: 'comment', approvedBy: null, approvedAt: null };
        }
        await ref.update(update);
      }
    }
  }

  // hub -> GitHub: tasks changed above, open tasks without an issue, and anything that failed to update before.
  for (const t of await all()) {
    const open = !CLOSED.includes(phaseOf(t));
    if (!(touched.has(t.id) || t.githubDirty || (open && !(t.github?.issue && t.github.repo === repo)))) continue;
    try {
      await pushTask(hub, gh, t.id, repo);
      summary.pushed++;
    } catch (e) {
      summary.warnings.push(`${t.id}: ${e.message}`);
    }
  }
  await hub.col('projects').doc(project).set({ github: { ...link, pulledAt: startedAt } }, { merge: true });
  return summary;
}

/**
 * For the online hub, which has no GitHub sign-in: marks changed tasks of linked projects so the
 * next  hub github sync  (or hub start) on a computer sends the changes to their issues.
 */
export async function markForGitHub(hub, taskIds) {
  for (const id of [...new Set(taskIds.filter(Boolean))]) {
    try {
      const t = await hub.getTask(id);
      if (await repoFor(hub, t.project)) await hub.col('tasks').doc(t.id).update({ githubDirty: true });
    } catch {
      // not important here
    }
  }
}
