import fs from 'node:fs';
import { SIGN_IN } from './signin-status.js';
import { jobUser } from './runas.js';
import { relTime, toDate } from './time.js';

/**
 * GH-52 (AH-0282), "fail loudly": when the hub can't work, it says so, so a broken hub never looks
 * like a quiet day. An outage is one thing the hub can't reach on one computer: an AI (not signed in,
 * or its command won't start), GitHub (gh signed out, or GitHub unreachable), a project's folder, or
 * every AI at once. The hub's own background passes (hub tick, hub daemon) record and clear them in
 * the shared database, so hub status, hub agents, hub run and the online hub all show them, with
 * the reason, since when, and the work waiting because of it. One that lasts NOTIFY_AFTER_MS is sent
 * to the user once, as a hub question (the hub's existing way to ask the user for something), and
 * that question is marked answered by itself when the outage ends.
 *
 * Out of usage is not an outage of one AI: it ends by itself at the reset and is shown as "OUT of
 * usage" already. It counts toward "every AI at once".
 */

/** How long an outage lasts before the user is told (two or more passes, so a blip never notifies). */
export const NOTIFY_AFTER_MS = 5 * 60e3;
/** An outage that hasn't changed is written again at most this often ("last checked"). */
const TOUCH_MS = 5 * 60e3;
const KINDS = new Set(['ai', 'github', 'folder', 'all']);

/** Outages are kept only where the hub has its database (not in tests with a stand-in hub). */
export const canRecordOutages = (hub) => typeof hub?.col === 'function' && typeof hub?.db?.runTransaction === 'function';

/** The database ID of an outage: one per kind, subject and computer. */
export function outageId({ kind, agent = null, project = null, computer }) {
  if (!KINDS.has(kind)) throw new Error(`Unknown outage kind "${kind}".`);
  return [kind, agent || project || 'all', computer].map((part) => encodeURIComponent(String(part))).join('~');
}

/** What can't be reached, in words: "codex on pc1". */
export function outageSubject(o) {
  const where = o.computer ? ` on ${o.computer}` : '';
  if (o.kind === 'ai') return `${o.agent}${where}`;
  if (o.kind === 'github') return `GitHub for project "${o.project}"${where}`;
  if (o.kind === 'folder') return `the folder of project "${o.project}"${where}`;
  return `every AI${where}`;
}

/**
 * What a GitHub error means, or null when it doesn't say GitHub is out of reach (another failure,
 * such as a pull request the hub may not read).
 */
export function classifyGitHubError(message) {
  const m = String(message || '');
  if (/gh\)? is not installed/i.test(m)) return { reason: 'the GitHub CLI (gh) is not installed', fix: 'run the Agent Hub installer again' };
  if (/not logged in|gh auth login|authentication required|requires authentication|bad credentials|HTTP 401|token .*(expired|revoked|invalid)|no oauth token/i.test(m)) {
    return { reason: "the GitHub CLI (gh) isn't signed in, or its sign-in expired", fix: 'gh auth login   (check with: gh auth status)' };
  }
  if (/rate limit/i.test(m)) return { reason: "GitHub's rate limit was reached", fix: 'nothing; it resets within the hour' };
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|could not resolve|error connecting|connection (refused|reset|timed out)|timed? ?out|network is unreachable|HTTP 5\d\d|502 Bad Gateway|503 Service|504 Gateway/i.test(m)) {
    return { reason: "GitHub couldn't be reached", fix: "check this computer's internet connection, and https://www.githubstatus.com" };
  }
  return null;
}

/** How to fix an AI that isn't signed in on this computer (as the AI account when jobs run as one). */
export function signInFix(agent, config) {
  const login = SIGN_IN[agent]?.login;
  const user = jobUser(config);
  const check = user ? `hub signin --user ${user}` : 'hub signin';
  if (!login) return `check with: ${check}`;
  return user ? `sudo -iu ${user}  then  ${login}   (check with: ${check})` : `${login}   (check with: ${check})`;
}

/** True when a project's recorded folder no longer exists on this computer. */
export function folderMissing(dir, exists = fs.existsSync) {
  return Boolean(dir) && !exists(dir);
}

/** The work waiting on an outage: [{ id, what }] where what is "review", "rework" or the task's phase. */
export function waitingWork(task, kind) {
  return { id: task.id, what: kind === 'review' ? 'review' : kind === 'rework' ? 'rework' : task.phase || 'dev' };
}

/** "2 reviews (AH-1, AH-2), 1 dev (AH-3)" */
export function formatWaiting(blocking = []) {
  const groups = new Map();
  for (const b of blocking) groups.set(b.what, [...(groups.get(b.what) || []), b.id]);
  return [...groups].map(([what, ids]) => `${ids.length} ${what}${ids.length > 1 && what === 'review' ? 's' : ''} (${ids.join(', ')})`).join(', ');
}

function fromSnap(doc) {
  const d = doc.data();
  return { ...d, id: doc.id, since: toDate(d.since), lastSeen: toDate(d.lastSeen), blocking: d.blocking || [] };
}

/** Every recorded outage, oldest first. */
export async function listOutages(hub) {
  if (!canRecordOutages(hub)) return [];
  const snap = await hub.col('outages').get();
  return snap.docs.map(fromSnap).sort((a, b) => a.since - b.since);
}

/**
 * Records an outage, or brings the one already recorded up to date (its "since" stays). Returns it.
 * source: "signin" (a sign-in check failed) or "start" (a job's command wouldn't start) for an AI.
 */
export async function reportOutage(hub, { kind, agent = null, project = null, computer, reason, fix = '', source = null, blocking = [] }) {
  const ref = hub.col('outages').doc(outageId({ kind, agent, project, computer }));
  const now = hub.now();
  return hub.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const fields = { reason: String(reason), fix: String(fix || ''), source, blocking };
    if (!snap.exists) {
      const data = { kind, agent, project, computer, ...fields, since: now, lastSeen: now, notified: null };
      tx.create(ref, data);
      return { ...data, id: ref.id, isNew: true };
    }
    const cur = snap.data();
    const changed = Object.entries(fields).some(([k, v]) => JSON.stringify(cur[k] ?? null) !== JSON.stringify(v ?? null));
    const last = toDate(cur.lastSeen);
    if (changed || !last || now - last >= TOUCH_MS) tx.update(ref, { ...fields, lastSeen: now });
    return { ...fromSnap(snap), ...fields, isNew: false };
  });
}

/**
 * Ends an outage. If the user was told about it, their question is marked answered ("works again"),
 * so it leaves their list without them doing anything. Returns the outage that ended, or null.
 */
export async function clearOutage(hub, outage) {
  const ref = hub.col('outages').doc(outage.id || outageId(outage));
  const ended = await hub.db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    tx.delete(ref);
    return fromSnap(snap);
  });
  const noteId = ended?.notified ? await questionFor(hub, ended) : null;
  if (noteId) {
    try {
      await hub.editNote({ id: noteId, agent: 'hub', answer: `Fixed: the hub can use ${outageSubject(ended)} again (${hub.now().toISOString()}). Nothing to do.` });
    } catch {
      // The question was answered or removed already.
    }
  }
  return ended;
}

/** The question sent to the user for an outage: { title, body }. */
export function outageQuestion(o) {
  const subject = outageSubject(o);
  const title = o.kind === 'ai'
    ? `The hub can't use ${subject}: ${o.reason}`
    : o.kind === 'github'
      ? `The hub can't read ${subject}: ${o.reason}`
      : o.kind === 'folder'
        ? `The hub can't find ${subject}`
        : `No AI can take work on ${o.computer}: ${o.reason}`;
  const body = [
    `Since ${o.since.toISOString()}: ${o.reason}.`,
    o.blocking?.length ? `Waiting because of it: ${formatWaiting(o.blocking)}.` : '',
    o.fix ? `To fix it: ${o.fix}` : '',
    'The hub sends this once. It marks this question answered by itself when it works again, so you don\'t need to reply.',
  ].filter(Boolean).join('\n');
  return { title, body };
}

/** A marker that has said "sending" this long without a question ID is from a pass that didn't finish. */
const PENDING_MS = 2 * 60e3;

/** The stable key of an outage's question: the same outage (same start) never gets two. */
const questionKey = (o) => `outage:${o.id}:${o.since.toISOString()}`;

/** The ID of the question sent for an outage, from the outage or (if its ID wasn't saved) by its key. */
async function questionFor(hub, o) {
  if (o.notified && o.notified !== 'pending') return o.notified;
  const snap = await hub.col('notes').where('key', '==', questionKey(o)).limit(1).get();
  return snap.empty ? null : snap.docs[0].id;
}

/**
 * Tells the user, once, about each outage on this computer that has lasted NOTIFY_AFTER_MS. Returns
 * the questions it added. The outage is marked "pending" first, so two passes never send it twice,
 * and the question carries a stable key, so a pass that stops before saving the question's ID on
 * the outage is finished by a later one (which finds the question by its key) instead of sending again.
 */
export async function notifyOutages(hub, { computer, now = hub.now() } = {}) {
  if (!canRecordOutages(hub)) return [];
  const sent = [];
  for (const o of await listOutages(hub)) {
    if (o.computer !== computer || now - o.since < NOTIFY_AFTER_MS) continue;
    const pendingAt = toDate(o.pendingAt);
    const unfinished = o.notified === 'pending' && (!pendingAt || now - pendingAt >= PENDING_MS);
    if (o.notified && !unfinished) continue;
    const ref = hub.col('outages').doc(o.id);
    if (unfinished) {
      const found = await questionFor(hub, o);
      if (found) {
        await ref.update({ notified: found });
        continue;
      }
    }
    const claimed = await hub.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() : null;
      // Recomputed here: of two passes recovering the same unfinished send, only the first claims it.
      const curPendingAt = toDate(cur?.pendingAt);
      const expired = cur?.notified === 'pending' && (!curPendingAt || now - curPendingAt >= PENDING_MS);
      if (!cur || (cur.notified && !expired)) return false;
      tx.update(ref, { notified: 'pending', pendingAt: now });
      return true;
    });
    if (!claimed) continue;
    const q = outageQuestion(o);
    let note;
    try {
      note = await hub.addNote({ ...q, type: 'question', project: o.project || null, agent: 'hub', tags: ['outage'], key: questionKey(o) });
    } catch (e) {
      await ref.update({ notified: null }).catch(() => {});
      throw e;
    }
    sent.push({ outage: o.id, note: note.id, title: q.title });
    // If this fails, the outage stays "pending" and a later pass finds the question by its key.
    await ref.update({ notified: note.id }).catch(() => {});
  }
  return sent;
}

/** "Can't work right now" lines for hub status, hub agents and hub run (none when nothing is out). */
export function formatOutages(outages, now) {
  if (!outages?.length) return [];
  const lines = ["Can't work right now:"];
  for (const o of outages) {
    lines.push(`  ${outageSubject(o)}: ${o.reason}, since ${when(o.since)} (${relTime(o.since, now)})${o.notified && o.notified !== 'pending' ? `; you were told (${o.notified})` : ''}`);
    if (o.blocking?.length) lines.push(`    waiting because of it: ${formatWaiting(o.blocking)}`);
    if (o.lastSeen && now - o.lastSeen > 3 * TOUCH_MS) lines.push(`    last checked ${relTime(o.lastSeen, now)}`);
    if (o.fix) lines.push(`    fix: ${o.fix}`);
  }
  return lines;
}

function when(d) {
  return d ? d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : 'unknown';
}

/**
 * Brings this computer's AI, folder and "every AI" outages up to date after a full background
 * dispatch pass. Returns notes for the pass. Arguments, all about this computer and this pass:
 * - checked: Map agent -> why its sign-in check failed, or null when it passed;
 * - recheck(agent): the same check for an AI not checked this pass (undefined: not a runner here now);
 * - startFailures: Map agent -> why its command wouldn't start; startedAgents: Set of AIs that started;
 * - waitingOn: Map task ID -> { kind, agents } (the AIs it waited for that couldn't run);
 * - missing: Map project -> { dir, tasks } (its recorded folder is gone);
 * - waiting: tasks that wanted an AI and got none; runners: AIs that may run here;
 * - out: Set of AIs out of usage; usageBlocked(agent): why routing holds it back, or null;
 * - fixFor(agent): how to sign it in again.
 */
export async function recordDispatchOutages(hub, {
  computer, checked, recheck, startFailures, startedAgents, waitingOn, missing, waiting, runners, out, usageBlocked, fixFor, tasks,
}) {
  const notes = [];
  const existing = (await listOutages(hub)).filter((o) => o.computer === computer);
  const byTask = new Map(tasks.map((t) => [t.id, t]));
  const blockingFor = (agent) => [...waitingOn].filter(([, w]) => w.agents.includes(agent))
    .map(([id, w]) => waitingWork(byTask.get(id) || { id }, w.kind));

  // An AI with an outage that this pass didn't check is checked now, so a fixed sign-in clears.
  const prior = new Map(existing.filter((o) => o.kind === 'ai').map((o) => [o.agent, o]));
  for (const agent of prior.keys()) {
    if (!checked.has(agent) && !startedAgents.has(agent) && !startFailures.has(agent)) checked.set(agent, await recheck(agent));
  }
  for (const agent of new Set([...checked.keys(), ...startFailures.keys(), ...startedAgents])) {
    const why = checked.get(agent);
    const was = prior.get(agent);
    if (why) {
      const o = await reportOutage(hub, { kind: 'ai', agent, computer, reason: why, fix: fixFor(agent), source: 'signin', blocking: blockingFor(agent) });
      if (o.isNew) notes.push(`${agent} can't run jobs on this computer: ${why}.`);
    } else if (startFailures.has(agent) && !startedAgents.has(agent)) {
      await reportOutage(hub, { kind: 'ai', agent, computer, reason: `its command wouldn't start (${startFailures.get(agent)})`,
        fix: 'look at the job log, and run  hub doctor', source: 'start', blocking: blockingFor(agent) });
    } else if (was && (why === undefined || startedAgents.has(agent) || was.source !== 'start')) {
      // Signed in again, started a job, or no longer a runner here (uninstalled or turned off: a choice).
      await clearOutage(hub, was);
      notes.push(`${agent} can run jobs on this computer again.`);
    }
  }

  // A project's recorded folder that is gone.
  for (const [project, { dir, tasks: held }] of missing) {
    await reportOutage(hub, { kind: 'folder', project, computer, reason: `${dir} doesn't exist`,
      fix: `put it back, or tell the hub where it is now:  hub project move ${project} <folder>`, blocking: held.map((t) => waitingWork(t, null)) });
  }
  for (const o of existing.filter((x) => x.kind === 'folder' && !missing.has(x.project))) await clearOutage(hub, o);

  // Every AI at once: work is waiting, nothing started, and every AI that may run here is out of
  // usage, held back by its usage, or can't be reached. When none is out of usage, each AI's own
  // outage above already says it all, so the user isn't told the same thing twice.
  const usageOut = (agent) => (out.has(agent) ? 'is out of usage' : usageBlocked(agent) || null);
  const why = (agent) => usageOut(agent) || checked.get(agent) || null;
  const allBlocked = runners.length > 0 && !startedAgents.size && waiting.length > 0 && runners.every((agent) => why(agent))
    && runners.some((agent) => usageOut(agent));
  const all = existing.find((o) => o.kind === 'all');
  if (allBlocked) {
    const reason = runners.map((agent) => `${agent}: ${why(agent)}`).join('; ');
    const o = await reportOutage(hub, { kind: 'all', computer, reason,
      fix: 'see the line for each AI; out of usage ends by itself at the reset', blocking: waiting.map((w) => waitingWork(w.task, w.kind)) });
    if (o.isNew) notes.push(`No AI can take work on this computer right now: ${reason}.`);
  } else if (all) {
    await clearOutage(hub, all);
  }
  return notes;
}

/** GitHub outages from a background sync of one project: recorded on failure, cleared on success. */
export async function recordGitHubOutage(hub, { project, computer, error = null }) {
  if (!canRecordOutages(hub)) return null;
  if (!error) {
    const id = outageId({ kind: 'github', project, computer });
    const snap = await hub.col('outages').doc(id).get();
    return snap.exists ? clearOutage(hub, { id }) : null;
  }
  const known = classifyGitHubError(error.message || error);
  const reason = known?.reason || `couldn't read GitHub (${String(error.message || error).split('\n')[0].slice(0, 200)})`;
  return reportOutage(hub, { kind: 'github', project, computer, reason, fix: known?.fix || 'run  hub github status  on that computer' });
}
