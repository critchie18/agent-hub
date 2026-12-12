import { HubError } from './errors.js';
import { readConfig, reviewLimits } from './config.js';
import { toDate } from './time.js';
import { phaseOf, PHASES, approvalReason } from './store.js';
import { PHASE_LABEL, taskMarker, EVENT_MARKER, TASK_MARKER_RE, TRUSTED_ASSOCIATIONS } from './github.js';
import { prLinks, safePilotSettings, safeReviewSettings, workVendorsOf } from './workflow.js';
import { ciState, safeWorkflowSettings } from './task-workflows.js';
import {
  advanceIssueBookmark,
  allowedPrRepos,
  buildPrBookmark,
  commentBookmarkSince,
  filterIssuesFromBookmark,
  inspectReviewPrs,
  isReviewPostingLive,
  postPendingReviewToPrs,
  prChangedFromBookmark,
  reviewRunSettings,
} from './review-runs.js';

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

const AUTO_APPROVE_ASSOCIATIONS = ['OWNER', 'COLLABORATOR'];
const associationOf = (value) => typeof value === 'string' ? value.trim().toUpperCase() : null;

const CLOSED = ['done', 'cancelled'];
const toMs = (d) => toDate(d)?.getTime() ?? 0;
const POSTED_ACTIONS = new Set(['created', 'phase', 'priority', 'note', 'link', 'review', 'review-requested', 'handoff', 'done', 'took-over', 'released']);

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

const OWNED_LABELS = new Set(['agent-hub', 'needs review', ...PHASES.map(PHASE_LABEL)]);

function priorityFrom(labels = []) {
  const priorities = labels.map(({ name }) => name.match(/^P([0-3])$/i))
    .filter(Boolean).map((match) => Number(match[1]));
  return priorities.length ? Math.min(...priorities) : undefined;
}

function labelsFor(t) {
  return ['agent-hub', PHASE_LABEL(phaseOf(t)), ...(t.review ? ['needs review'] : [])];
}

function priorityLabel(t) {
  return `P${t.priority ?? 2}`;
}

async function syncIssueLabels(gh, repo, number, task) {
  const current = await gh.issueLabels(repo, number);
  const desired = labelsFor(task);
  const names = new Set(current.map(({ name }) => name.toLowerCase()));
  const add = desired.filter((name) => !names.has(name));
  const priority = priorityLabel(task).toLowerCase();
  if (task.priorityLabelPending ? !names.has(priority) : priorityFrom(current) === undefined) {
    add.push(priorityLabel(task));
  }
  if (add.length) await gh.addIssueLabels(repo, number, add);
  for (const { name } of current) {
    const normalized = name.toLowerCase();
    const outdatedPriority = task.priorityLabelPending && /^p[0-3]$/.test(normalized) && normalized !== priority;
    if (outdatedPriority || (OWNED_LABELS.has(normalized) && !desired.includes(normalized))) {
      await gh.removeIssueLabel(repo, number, name);
    }
  }
}

function describe(e) {
  const who = `**${e.agent || 'someone'}**${e.role ? ` (${e.role})` : ''}`;
  const note = e.note ? `: ${e.note}` : '';
  switch (e.action) {
    case 'created': return `${who} created this task (phase \`${e.to}\`)`;
    case 'priority': return `${who} changed the priority${note}`;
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
        const r = await gh.createIssue(repo, { title: issueTitle(t), body: issueBody(t), labels: [...labelsFor(t), priorityLabel(t)] });
        issue = { repo, issue: r.number, url: r.url, postedThrough: null, state: 'open' };
        await ref.update({ github: issue, githubCreating: null });
      }
    }
    t = await hub.getTask(t.id);
    const closed = CLOSED.includes(phaseOf(t));
    const state = closed ? 'closed' : 'open';
    await syncIssueLabels(gh, repo, issue.issue, t);
    const stateReason = closed ? (phaseOf(t) === 'cancelled' ? 'not_planned' : 'completed') : null;
    if (issue.state !== state || (closed && issue.stateReason !== stateReason)) {
      await gh.updateIssue(repo, issue.issue, {
        state,
        ...(closed ? { state_reason: stateReason } : {}),
      });
      await ref.update({ 'github.state': state, 'github.stateReason': stateReason });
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
    await hub.db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data();
      if (cur.priority !== t.priority) {
        // An older push may have written labels after a newer one. Reconcile again.
        if (t.priorityLabelPending) tx.update(ref, { githubDirty: true, priorityLabelPending: true });
        return;
      }
      if (t.priorityLabelPending) tx.update(ref, { githubDirty: false, priorityLabelPending: false });
      else if (!cur.priorityLabelPending) tx.update(ref, { githubDirty: false });
    });
    return (await hub.getTask(t.id)).github;
  } catch (e) {
    await ref.update({
      githubDirty: true,
      ...(t.priorityLabelPending ? { priorityLabelPending: true } : {}),
    }).catch(() => {});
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

async function projectTasks(hub, project) {
  return (await hub.col('tasks').where('project', '==', project).get()).docs.map((d) => ({ id: d.id, ...d.data() }));
}

/**
 * Only the project's tasks that these issues can match: those linked to one of the issues, and the
 * unlinked ones an issue's task marker names. Reading every task in the project instead (done ones
 * included) on each sync pass was most of the daemon's database reads.
 */
async function tasksForIssues(hub, project, repo, issues) {
  const found = new Map();
  const keep = (doc) => {
    if (doc.exists && doc.data().project === project) found.set(doc.id, { id: doc.id, ...doc.data() });
  };
  const numbers = [...new Set(issues.map((issue) => issue.number))];
  for (let i = 0; i < numbers.length; i += 30) { // Firestore's limit for an "in" query
    const snap = await hub.col('tasks').where('github.issue', 'in', numbers.slice(i, i + 30)).get();
    for (const doc of snap.docs) if (doc.data().github?.repo === repo) keep(doc);
  }
  const marked = new Set(issues.map((issue) => (issue.body || '').match(TASK_MARKER_RE)?.[1]).filter(Boolean));
  for (const id of marked) if (!found.has(id)) keep(await hub.col('tasks').doc(id).get());
  return [...found.values()];
}

/** The project's tasks the hub may have to send to GitHub: changed ones, unsent ones and open ones. */
async function tasksToPush(hub, project, touched) {
  const found = new Map();
  const dirty = await hub.col('tasks').where('githubDirty', '==', true).get();
  for (const doc of dirty.docs) if (doc.data().project === project) found.set(doc.id, { id: doc.id, ...doc.data() });
  for (const t of await hub.openTasks(project)) if (!found.has(t.id)) found.set(t.id, t);
  for (const id of touched) {
    const doc = await hub.col('tasks').doc(id).get();
    if (doc.exists) found.set(id, { id, ...doc.data() });
  }
  return [...found.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Did a trusted person (owner, member, collaborator, or the signed-in gh user) open this issue? */
function trustedAuthor(issue, me) {
  if (TRUSTED_ASSOCIATIONS.has(String(issue.author_association || '').toUpperCase())) return true;
  const login = String(issue.user?.login || '').toLowerCase();
  return Boolean(me && login && login === me);
}

function issueActions(tasks, issues, repo, importIssues, me = null) {
  const byIssue = new Map(tasks.filter((t) => t.github?.repo === repo && t.github?.issue).map((t) => [t.github.issue, t]));
  const unbound = new Map(tasks.filter((t) => !t.github?.issue).map((t) => [t.id, t]));
  const actions = [];
  for (const issue of issues) {
    const linked = byIssue.get(issue.number);
    const marker = (issue.body || '').match(TASK_MARKER_RE);
    // Task IDs are easy to guess, so only a trusted author's issue can claim a task through its marker.
    const marked = marker && trustedAuthor(issue, me) && unbound.get(marker[1]);
    if (linked) actions.push({ issue, task: linked, action: 'sync' });
    else if (marked) {
      unbound.delete(marked.id);
      actions.push({ issue, task: marked, action: 'bind' });
    } else if (importIssues && issue.state === 'open') {
      actions.push({ issue, action: 'import' });
    }
  }
  return actions;
}

export async function planLink(hub, gh, project, repo, { importIssues = true } = {}) {
  const tasks = await projectTasks(hub, project);
  const actions = issueActions(tasks, await gh.issuesSince(repo, null), repo, importIssues, await gh.me());
  const bound = actions.filter(({ action }) => action === 'bind')
    .map(({ issue, task }) => ({ task: task.id, issue: issue.number, title: issue.title }));
  const boundIds = new Set(bound.map(({ task }) => task));
  const created = tasks.filter((t) => !boundIds.has(t.id) && !(t.github?.repo === repo && t.github?.issue) &&
    (!CLOSED.includes(phaseOf(t)) || t.githubDirty))
    .map((t) => ({ task: t.id, title: t.title }));
  const imported = actions.filter(({ action }) => action === 'import')
    .map(({ issue }) => ({ issue: issue.number, title: issue.title }));
  return { project, repo, created, imported, bound };
}

/**
 * Everything besides the PR itself that decides how a linked PR's reviews are evaluated: the review
 * settings, whether CI is read for metrics, and the task's links, builder and phase. Saved with the
 * PR bookmark so a change to any of them re-evaluates the PR on the next sync.
 */
export function prReviewPolicy(task, cfg) {
  const { crossVendor, acceptGithubReview, githubReviewerVendors } = safeReviewSettings(cfg);
  return JSON.stringify([
    crossVendor, acceptGithubReview,
    Object.entries(githubReviewerVendors || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Boolean(safePilotSettings(cfg).metrics),
    prLinks(task).map((l) => `${l.repo}#${l.number}`).sort(),
    task?.builder || null, task?.builderVendor || null, task?.workedBy?.dev || null,
    workVendorsOf(task, 'dev').sort(),
    phaseOf(task), task?.review?.phase || null, task?.review?.author || null,
  ]);
}

function appLogins(cfg) {
  return new Set(Object.entries(cfg?.github?.apps || {}).map(([ai, app]) =>
    (app.slug || `agent-hub-${ai}`).toLowerCase() + '[bot]'));
}

async function readReviews(gh, link) {
  return gh.pullRequestReviews
    ? gh.pullRequestReviews(link.repo, link.number)
    : gh.list(`repos/${link.repo}/pulls/${link.number}/reviews?per_page=100`);
}

// Audit every linked PR independently of review credit, metrics and head changes.
async function auditApprovals(hub, gh, task, links, bots) {
  let primary;
  for (const link of links) {
    const reviews = await readReviews(gh, link);
    const eligible = [];
    for (const review of reviews) {
      const login = review.user?.login?.toLowerCase();
      if (review.state !== 'APPROVED' || !bots.has(login)) {
        eligible.push(review);
        continue;
      }
      await hub.upsertNote({
        key: `app-approval:${task.id}:${link.repo}:${link.number}:${login}:${review.id ?? review.submitted_at}`,
        title: `${login} approved PR #${link.number}. No AI approves on GitHub.`,
        body: link.url, tags: ['app-approval'], project: task.project, taskIds: [task.id],
        type: 'finding', severity: 'high', confidence: 'confirmed', evidence: review.html_url || link.url,
      });
    }
    if (link === links[0]) primary = eligible;
  }
  return primary;
}

/**
 * Reads a task's linked GitHub PR (reviews, merge state, and CI checks when pilot.metrics is on)
 * and applies cross-vendor review gate / pilot metrics via hub.recordGithubPrReview.
 */
export async function syncTaskGithubPrReview(hub, gh, task, config = undefined) {
  const cfg = config !== undefined ? config : readConfig();
  const links = prLinks(task);
  if (!links.length) return null;
  const bots = appLogins(cfg);
  if (bots.size && !safeReviewSettings(cfg).acceptGithubReview && !safePilotSettings(cfg).metrics) {
    await auditApprovals(hub, gh, task, links, bots);
    return null;
  }
  const link = links[0];
  const pr = gh.pullRequest ? await gh.pullRequest(link.repo, link.number) : await gh.api('GET', `repos/${link.repo}/pulls/${link.number}`);
  // Codex review of PR 386: the verdict also depends on review settings and on the task (its links,
  // builder and phase), so a change to any of those re-evaluates the PR even when the PR is unchanged.
  const policy = prReviewPolicy(task, cfg);
  if (!bots.size && task.prBookmark && !task.ciHold && task.prBookmark.policy === policy && !prChangedFromBookmark(pr, task.prBookmark)) {
    return { accepted: Boolean(task.githubReview), skipped: true, reason: 'unchanged since saved PR bookmark', task };
  }
  const reviews = bots.size ? await auditApprovals(hub, gh, task, links, bots) : await readReviews(gh, link);
  let checkRuns = [];
  let statuses = [];
  if (safePilotSettings(cfg).metrics && pr?.head?.sha) {
    try {
      const cr = gh.commitCheckRuns
        ? await gh.commitCheckRuns(link.repo, pr.head.sha)
        : await gh.api('GET', `repos/${link.repo}/commits/${pr.head.sha}/check-runs?per_page=100`);
      checkRuns = cr?.check_runs || [];
    } catch {
      // CI checks are best-effort for metrics
    }
    try {
      const st = gh.commitStatus
        ? await gh.commitStatus(link.repo, pr.head.sha)
        : await gh.api('GET', `repos/${link.repo}/commits/${pr.head.sha}/status`);
      statuses = st?.statuses || [];
    } catch {
      // Commit statuses are best-effort for metrics
    }
  }
  const res = await hub.recordGithubPrReview({
    taskId: task.id,
    pr: { ...pr, repo: link.repo, number: link.number, html_url: pr?.html_url || link.url },
    reviews,
    checkRuns,
    statuses,
    config: cfg,
  });
  if (typeof hub.col === 'function') {
    await hub.col('tasks').doc(task.id).update({ prBookmark: { ...buildPrBookmark(pr, reviews), policy } }).catch(() => {});
  }
  return res;
}

/**
 * GH-350: reads the automatic tests (CI) on a task's linked pull request (its head commit's check
 * runs and commit statuses) and records them on the task (hub.recordCi). Returns the task with ci,
 * or null when it links no pull request.
 */
export async function checkTaskCi(hub, gh, task) {
  const links = prLinks(task);
  if (!links.length) return null;
  // Codex review of PR 358: every linked pull request's tests count. One result covers them all:
  // failing if any fails, else running if any runs, else none if one has no tests, else passing.
  const results = [];
  for (const link of links) results.push(await prCiState(gh, link));
  const many = results.length > 1;
  const named = (r, list) => list.map((x) => (many ? `#${r.link.number} ${x}` : x));
  const rank = { failing: 3, pending: 2, none: 1, passing: 0 };
  const worst = results.reduce((a, r) => (rank[r.state.state] > rank[a] ? r.state.state : a), 'passing');
  return hub.recordCi({
    taskId: task.id,
    ci: {
      pr: links.map((l) => l.url).join(' '),
      sha: results.map((r) => r.sha).join(','),
      state: worst,
      failing: results.flatMap((r) => named(r, r.state.failing)),
      pending: results.flatMap((r) => named(r, r.state.pending)),
      total: results.reduce((n, r) => n + r.state.total, 0),
      ...(many ? { none: results.filter((r) => r.state.state === 'none').map((r) => r.link.url) } : {}),
    },
  });
}

/** The automatic tests on one pull request's head commit: { link, sha, state }. */
async function prCiState(gh, link) {
  const pr = gh.pullRequest ? await gh.pullRequest(link.repo, link.number) : await gh.api('GET', `repos/${link.repo}/pulls/${link.number}`);
  const sha = pr?.head?.sha;
  if (!sha) throw new HubError(`GitHub didn't say which commit ${link.url} is at.`);
  const cr = gh.commitCheckRuns
    ? await gh.commitCheckRuns(link.repo, sha)
    : await gh.api('GET', `repos/${link.repo}/commits/${sha}/check-runs?per_page=100`);
  const st = gh.commitStatus
    ? await gh.commitStatus(link.repo, sha)
    : await gh.api('GET', `repos/${link.repo}/commits/${sha}/status?per_page=100`);
  const statuses = st?.statuses || [];
  const state = ciState(cr?.check_runs || [], statuses);
  // GitHub's combined state covers every commit status, also ones past the first page.
  const combined = String(st?.state || '').toLowerCase();
  if (statuses.length && ['failure', 'error'].includes(combined) && state.state !== 'failing') {
    state.state = 'failing';
    state.failing.push('a commit status the hub couldn\'t read (GitHub says the statuses failed)');
  }
  // Only the first 100 check runs and statuses come back; more than that still running or failing isn't "passing".
  const unread = [
    [Number(cr?.total_count) - (cr?.check_runs || []).length, 'checks'],
    [Number(st?.total_count) - statuses.length, 'commit statuses'],
  ].filter(([n]) => n > 0);
  if (state.state === 'passing' && (unread.length || (statuses.length && combined === 'pending'))) {
    state.state = 'pending';
    for (const [n, what] of unread) state.pending.push(`${n} more ${what} the hub couldn't read`);
    if (!unread.length) state.pending.push('a commit status GitHub still shows as pending');
  }
  return { link, sha, state };
}

function importKey(project, repo, issueNumber) {
  return `github-import-${project}-${String(repo).toLowerCase().replace(/[^a-z0-9._-]+/g, '~')}-${issueNumber}`;
}

async function ensureTrackingComment(hub, gh, repo, issue, task) {
  if (task.github?.trackingPosted) return;
  const marker = taskMarker(task.id);
  let alreadyOnGithub = false;
  if (Number(issue.comments) > 0) {
    const existing = await gh.commentsSince(repo, issue.number, null);
    alreadyOnGithub = Array.isArray(existing) && existing.some((c) => String(c?.body || '').includes(marker));
  }
  if (!alreadyOnGithub) {
    await gh.comment(repo, issue.number, `Tracked in Agent Hub as **${task.id}**.\n\n${marker}\n${EVENT_MARKER}`);
  }
  await hub.col('tasks').doc(task.id).update({ 'github.trackingPosted': true });
  task.github = { ...(task.github || {}), trackingPosted: true };
}

/**
 * Applies GitHub's side to the hub: new issues become tasks, closures/reopenings are applied,
 * people's comments are added to task history. Then pushes tasks that need it.
 * GH-355: resumes from saved item bookmarks (`github.bookmarks.issues`, `task.github.commentsThrough`,
 * `task.prBookmark`) rather than a fixed or local-clock lookback window.
 * Returns a summary.
 */
export async function syncProject(hub, gh, project, { importIssues = true, autoApprove = AUTO_APPROVE_ASSOCIATIONS, config = undefined } = {}) {
  const cfg = config !== undefined ? config : readConfig();
  const allowed = Array.isArray(autoApprove) ? autoApprove.map(associationOf) : [];
  const trusted = new Set(AUTO_APPROVE_ASSOCIATIONS.filter((association) => allowed.includes(association)));
  const proj = await hub.getProject(project);
  const link = proj?.github;
  const repo = link?.repo;
  if (!repo) throw new HubError(`Project "${project}" isn't linked to GitHub. Link it:  hub github link <owner/repo>`);
  const startedAt = hub.now();
  const savedIssueBookmark = link.bookmarks?.issues || null;
  const querySince = savedIssueBookmark?.updatedAt || (link.pulledAt ? toDate(link.pulledAt).toISOString() : null);
  let currentIssueBookmark = savedIssueBookmark;
  const saveProjectBookmark = async (pulledAt = null) => {
    const nextGithub = {
      ...link,
      ...(pulledAt ? { pulledAt } : {}),
      ...(currentIssueBookmark ? { bookmarks: { ...(link.bookmarks || {}), issues: currentIssueBookmark } } : {}),
    };
    await hub.col('projects').doc(project).set({ github: nextGithub }, { mergeFields: ['github'] });
  };
  const summary = { repo, imported: [], closed: [], reopened: [], comments: 0, pushed: 0, warnings: [] };
  const touched = new Set();

  const rawIssues = await gh.issuesSince(repo, querySince);
  const issues = filterIssuesFromBookmark(rawIssues, savedIssueBookmark);
  const me = issues.length ? await gh.me() : null;
  const actions = issues.length ? issueActions(await tasksForIssues(hub, project, repo, issues), issues, repo, importIssues, me) : [];
  const actionByIssue = new Map(actions.map((entry) => [entry.issue.number, entry]));

  try {
    for (const issue of issues) {
      const entry = actionByIssue.get(issue.number);
      if (!entry) {
        currentIssueBookmark = advanceIssueBookmark(currentIssueBookmark, issue);
        continue;
      }
      const { action } = entry;
      let task = entry.task;
      const autoApproveImport = action === 'import' && trusted.has(associationOf(issue.author_association));
      const priority = priorityFrom(issue.labels);
      if (action === 'bind') {
        const github = { repo, issue: issue.number, url: issue.html_url, postedThrough: null, commentsThrough: 0, trackingPosted: true };
        // Bound through a marker: a person approves it before the hub starts an AI on it.
        const gate = { githubNeedsApproval: 'bound', approvedBy: null, approvedAt: null };
        await hub.col('tasks').doc(task.id).update({ github, ...gate, ...(priority === undefined ? {} : { priority }) });
        task = { ...task, github, ...gate };
        touched.add(task.id);
      }
      if (action === 'import') {
        const metaRef = hub.col('meta').doc(importKey(project, repo, issue.number));
        const priorImport = await metaRef.get();
        let recovered = null;
        if (priorImport.exists && priorImport.data()?.taskId) {
          const snap = await hub.col('tasks').doc(priorImport.data().taskId).get();
          if (snap.exists) recovered = { id: snap.id, ...snap.data() };
        }
        if (recovered) {
          const ref = hub.col('tasks').doc(recovered.id);
          const github = {
            repo,
            issue: issue.number,
            url: issue.html_url,
            postedThrough: recovered.github?.postedThrough ?? null,
            commentsThrough: recovered.github?.commentsThrough ?? 0,
            ...(recovered.github?.commentsBookmarkAt ? { commentsBookmarkAt: recovered.github.commentsBookmarkAt } : {}),
            trackingPosted: Boolean(recovered.github?.trackingPosted),
          };
          if (!recovered.github?.issue) {
            await ref.update({ github });
            await hub.logEvent(ref, { agent: 'github', role: 'person', action: 'note', note: `from issue #${issue.number}, opened by @${issue.user?.login || 'someone'}` });
          }
          task = { ...recovered, github };
          await ensureTrackingComment(hub, gh, repo, issue, task);
          touched.add(recovered.id);
        } else {
          const issueLabels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean);
          const created = await hub.addTask({
            title: issue.title, details: String(issue.body || '').slice(0, 8000), project, priority, agent: 'github', role: 'person',
            ...(issueLabels.length ? { labels: issueLabels } : {}),
            config: cfg,
            mayRefuse: false, // never refuse an import; hub doctor lists it (AH-0203)
          });
          await metaRef.set({ taskId: created.id, project, repo, issue: issue.number, at: hub.now() });
          const ref = hub.col('tasks').doc(created.id);
          const github = { repo, issue: issue.number, url: issue.html_url, postedThrough: null, commentsThrough: 0, trackingPosted: false };
          await ref.update({ github });
          await hub.logEvent(ref, { agent: 'github', role: 'person', action: 'note', note: `from issue #${issue.number}, opened by @${issue.user?.login || 'someone'}` });
          // AH-0115: what the guard took out of the issue's title or text (kinds only, never the text).
          if (created.guardNotes?.length) {
            await hub.logEvent(ref, { agent: 'agent-hub', role: null, action: 'guard', note: `issue #${issue.number}: ${created.guardNotes.join(' ')}` });
            summary.warnings.push(`${created.id} (#${issue.number}): ${created.guardNotes.join(' ')}`);
          }
          task = { ...created, github };
          await ensureTrackingComment(hub, gh, repo, issue, task);
          summary.imported.push(`${created.id} (#${issue.number})`);
          touched.add(created.id);
        }
      } else if (action === 'sync' && task?.github?.trackingPosted === false) {
        await ensureTrackingComment(hub, gh, repo, issue, task);
      }
      // GitHub is authoritative for closing and reopening, unless the hub has a change it hasn't sent yet.
      const phase = phaseOf(task);
      if (!task.githubDirty) {
        const wantsClose = issue.state === 'closed' && !CLOSED.includes(phase);
        const wantsReopen = issue.state === 'open' && CLOSED.includes(phase);
        let allowed = true;
        if (wantsClose || wantsReopen) {
          const login = (wantsClose ? issue.closed_by?.login : null) || await gh.lastActor(repo, issue.number, wantsClose ? 'closed' : 'reopened');
          allowed = Boolean(login) && await gh.canMaintain(repo, login);
          if (!allowed) {
            summary.warnings.push(`${task.id}: issue #${issue.number} was ${wantsClose ? 'closed' : 'reopened'} on GitHub by ${login ? `@${login}` : 'someone unknown'}, who isn't a trusted maintainer, so the task was left as it is`);
          }
        }
        if (allowed && wantsClose) {
          const to = ['not_planned', 'duplicate'].includes(issue.state_reason) ? 'cancelled' : 'done';
          // A person closed it, so it closes (review gates are for the AIs' work).
          await hub.syncIssuePhase({ taskId: task.id, phase: to, issueState: issue.state, note: `issue #${issue.number} closed on GitHub` });
          summary.closed.push(task.id);
          touched.add(task.id);
        } else if (allowed && wantsReopen) {
          const back = [...PHASES].reverse().find((p) => !CLOSED.includes(p) && task.workedBy?.[p]) || 'dev';
          task = await hub.syncIssuePhase({ taskId: task.id, phase: back, issueState: issue.state, note: `issue #${issue.number} reopened on GitHub` });
          summary.reopened.push(task.id);
          touched.add(task.id);
        }
      }
      const ref = hub.col('tasks').doc(task.id);
      // Record each comment and its gate together so dispatch cannot see unapproved text.
      if (issue.comments > 0) {
        const through = task.github?.commentsThrough || 0;
        const comments = await gh.commentsSince(repo, issue.number, commentBookmarkSince(task));
        const pending = comments.filter((comment) => comment.id > through).sort((a, b) => a.id - b.id);
        for (const comment of pending) {
          const raw = String(comment.body || '');
          const fromHub = raw.includes(EVENT_MARKER);
          // AH-0115: an imported comment is redacted and stripped (it already exists on GitHub, so it isn't refused).
          const guarded = fromHub ? null : hub.guardText([{ key: 'body', where: 'The comment', text: raw.slice(0, 2000) }], { mayRefuse: false });
          const body = fromHub ? raw : `${guarded.values.body}${guarded.notes.length ? ` (Agent Hub: ${guarded.notes.join(' ')})` : ''}`;
          const bookmarkAt = comment.updated_at || comment.created_at || null;
          const added = await hub.db.runTransaction(async (tx) => {
            const current = (await tx.get(ref)).data();
            if (comment.id <= (current.github?.commentsThrough || 0)) return false;
            const update = {
              'github.commentsThrough': comment.id,
              ...(bookmarkAt ? { 'github.commentsBookmarkAt': bookmarkAt } : {}),
            };
            if (!fromHub) {
              if (!trusted.has(associationOf(comment.author_association)) && (autoApproveImport || !approvalReason(current))) {
                Object.assign(update, { githubNeedsApproval: 'comment', approvedBy: null, approvedAt: null });
              }
              hub.logEvent(ref, {
                agent: 'github', role: 'person', action: 'note', note: `@${comment.user?.login || 'someone'} on GitHub: ${body}`,
              }, tx);
            }
            tx.update(ref, update);
            return !fromHub;
          });
          task = { ...task, github: { ...(task.github || {}), commentsThrough: Math.max(task.github?.commentsThrough || 0, comment.id), ...(bookmarkAt ? { commentsBookmarkAt: bookmarkAt } : {}) } };
          if (added) summary.comments++;
        }
      }
      // Keep a trusted import undispatchable until all its existing comments have been checked.
      if (autoApproveImport) {
        await hub.db.runTransaction(async (tx) => {
          const current = (await tx.get(ref)).data();
          if (current.githubNeedsApproval || current.approvedBy) return;
          tx.update(ref, { approvedBy: 'github-trusted', approvedAt: hub.now() });
          hub.logEvent(ref, {
            agent: 'github', role: 'person', action: 'approved',
            note: `auto-approved: @${issue.user?.login || 'someone'} (${associationOf(issue.author_association)})`,
          }, tx);
        });
      }
      currentIssueBookmark = advanceIssueBookmark(currentIssueBookmark, issue);
    }
  } catch (err) {
    if (currentIssueBookmark !== savedIssueBookmark) {
      await saveProjectBookmark(null).catch(() => {});
    }
    throw err;
  }

  const shared = hub.configWithShared ? await hub.configWithShared(cfg) : cfg;
  const limits = reviewLimits(shared);
  const runCfg = reviewRunSettings(shared);
  const allowedRepos = allowedPrRepos({ configuredRepos: cfg?.reviewPacket?.allowedRepos, projectRepo: repo });

  // GH-355: flush any staged review verdicts waiting for their PR comment to post (e.g. deferred or retried).
  if (hub.claimPendingReviewPost) {
    for (const t of await hub.openTasks(project)) {
      if (!t.pendingReviewPost) continue;
      if (t.run && hub.liveRun?.(t.run, startedAt)) continue;
      if (isReviewPostingLive(t.pendingReviewPost, startedAt)) continue;
      if ((t.pendingReviewPost.attempts || 0) >= (limits.reviewFailedRuns ?? limits.failedRuns)) continue;
      const claimed = await hub.claimPendingReviewPost(t.id, { maxAttempts: limits.reviewFailedRuns ?? limits.failedRuns });
      if (!claimed) continue;
      try {
        if (runCfg.checkPrBeforeStart && allowedRepos.length) {
          const check = await inspectReviewPrs({
            gh,
            task: claimed.task,
            allowedRepos,
            work: claimed.pendingReviewPost.work || 'dev',
            expectedSha: claimed.pendingReviewPost.sha,
          });
          if (check.outcome === 'drop' || check.outcome === 'already-reviewed') {
            await hub.dropQueuedReview(t.id, null, check);
            touched.add(t.id);
            continue;
          }
          if (check.outcome === 'requeue') {
            await hub.requeueReviewForCommit(t.id, null, check);
            touched.add(t.id);
            continue;
          }
        }
        const postedPrs = await postPendingReviewToPrs(gh, t.id, claimed.pendingReviewPost);
        await hub.completePendingReview({ taskId: t.id, prs: postedPrs, config: shared });
        summary.reviewsPosted = (summary.reviewsPosted || 0) + 1;
        touched.add(t.id);
      } catch (e) {
        await hub.failPendingReviewPost({ taskId: t.id, error: e.message, prs: e.prs, config: shared });
        summary.warnings.push(`${t.id} review post: ${e.message}`);
      }
    }
  }

  // GH-350: the automatic tests on the pull requests of tasks in test or review, and of tasks
  // whose passed review waits for them (ciHold). Read before the PR reviews below, so an accepted
  // review moves the task on only once its tests are known to pass.
  if (!safeWorkflowSettings(shared).requireCi) {
    // Codex review of PR 358: with the check turned off, a passed review waiting for it moves on.
    for (const t of await hub.openTasks(project)) {
      if (!t.ciHold) continue;
      try {
        const res = await hub.releaseCiHold({ taskId: t.id });
        if (res?.movedTo) touched.add(t.id);
      } catch (e) {
        summary.warnings.push(`${t.id} CI: ${e.message}`);
      }
    }
  } else {
    for (const t of await hub.openTasks(project)) {
      if (!(['test', 'review'].includes(phaseOf(t)) || t.ciHold) || !prLinks(t).length) continue;
      try {
        const res = await checkTaskCi(hub, gh, t);
        if (res?.ciChanged) summary.ci = (summary.ci || 0) + 1;
        if (res?.ciChanged || res?.movedTo) touched.add(t.id);
        for (const w of res?.warnings || []) summary.warnings.push(w);
      } catch (e) {
        summary.warnings.push(`${t.id} CI: ${e.message}`);
      }
    }
  }

  // Configured apps also require approval audits when both optional features are off.
  const checkPrReviews = appLogins(cfg).size > 0 || safeReviewSettings(cfg).acceptGithubReview || safePilotSettings(cfg).metrics;
  if (checkPrReviews) {
    for (const t of await hub.openTasks(project)) {
      if (CLOSED.includes(phaseOf(t)) || !prLinks(t).length) continue;
      try {
        const res = await syncTaskGithubPrReview(hub, gh, t, cfg);
        if (res?.accepted || res?.movedTo || res?.cleared) touched.add(t.id);
      } catch (e) {
        summary.warnings.push(`${t.id} PR review: ${e.message}`);
      }
    }
  }

  // hub -> GitHub: tasks changed above, open tasks without an issue, and anything that failed to update before.
  for (const t of await tasksToPush(hub, project, touched)) {
    const open = !CLOSED.includes(phaseOf(t));
    if (!(touched.has(t.id) || t.githubDirty || (open && !(t.github?.issue && t.github.repo === repo)))) continue;
    try {
      await pushTask(hub, gh, t.id, repo);
      summary.pushed++;
    } catch (e) {
      summary.warnings.push(`${t.id}: ${e.message}`);
    }
  }
  await saveProjectBookmark(startedAt);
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
