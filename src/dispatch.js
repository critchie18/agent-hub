import os from 'node:os';
import { phaseOf, reviewWork, preferredReviewer, compareTasks, LOOP_CAP, approvalReason, needsDeployApproval } from './store.js';
import { canRun as canRunHere, RUNNERS, startJob } from './delegate.js';
import { readConfig } from './config.js';
import { readAllUsage } from './usage.js';
import { differentVendor, rankAgents, routingUsage, usageBlock, usesUsage } from './routing.js';
import { isLive, pidAlive } from './runs.js';

/**
 * The automated dev loop (AH-0013): after a task changes, the hub starts the right AI on the next
 * step: a review, rework after a review, or the next phase's work. Plan and spec:
 * docs/plans/AH-0013-automated-dev-loop.md, docs/specs/AH-0013-automated-dev-loop.md.
 */

export const DEFAULT_ORDER = ['claude', 'codex', 'antigravity', 'grok', 'muse'];
export const DEFAULT_MAX_JOBS = 2;
export const DEFAULT_DEV_RUNNER = 'codex';
const MAX_FAILED_RUNS = 2;

/** Why dispatch isn't starting anything for a task right now, or null if it could. */
export function skipReason(t, c) {
  const ph = phaseOf(t);
  if (['done', 'cancelled'].includes(ph)) return 'closed';
  if (c.live(t.run)) return `${t.run.agent} is already on it`;
  if (!c.loops?.has(t.project) && t.id !== c.allowTask) return `the automated loop is off for project "${t.project}" (turn it on: hub loop on)`;
  const approval = approvalReason(t);
  if (approval) return `waiting for the user to approve it (${approval})`;
  if (needsDeployApproval(t)) return `ready to deploy, waiting for your OK (hub task approve ${t.id} deploy)`;
  if (!c.folders[t.project]) return `this computer doesn't know the folder of project "${t.project}" (run any hub command in it once)`;
  if (t.waitingOn?.length) return `waiting for the user to answer ${t.waitingOn.join(', ')}`;
  if ((t.runFailures?.count || 0) >= MAX_FAILED_RUNS) return `${t.runFailures.count} jobs in a row ended without moving it on (last: ${t.runFailures.lastAgent}); it waits until someone touches it`;
  const capped = Object.entries(t.failCount || {}).find(([, n]) => n >= LOOP_CAP);
  if (capped) return `its ${capped[0]} work failed review ${capped[1]} times; the user was asked what to do`;
  if (t.status === 'claimed' && !c.stale(t) && !c.out.has(t.claimedBy)) return `claimed by ${t.claimedBy}`;
  return null;
}

/**
 * Who should be started on what next, or null. Pure (no database), so it's unit tested.
 * c: { out, order, reviewers, loops, allowTask, canRun, running: [{ agent, project, kind }], maxJobs, devRunner, folders, live, stale }
 */
export function nextJob(tasks, c) {
  if (c.running.length >= c.maxJobs) return null;
  const busy = new Set(c.running.map((r) => r.agent));
  const writing = new Set(c.running.filter((r) => r.kind !== 'review').map((r) => c.folders[r.project] || r.project));
  const order = c.order?.length ? c.order : DEFAULT_ORDER;
  const blocked = (a) => usageBlock(a, c.routing, c.usage);
  const rank = (agents, t, excluded) => c.routing
    ? rankAgents(agents, t, c.routing, c.usage, (a) => a !== excluded && Object.hasOwn(RUNNERS, a))
    : agents.map((agent) => ({ agent, reason: 'fallback order' }));
  const result = (task, agent, kind, reason, skipped = []) => {
    const window = c.usage?.get(agent);
    const reasons = [reason];
    if (window) reasons.push(`${window.name} is ${window.usedPercent}% used`);
    for (const [name, why] of usageReasons(task, skipped)) reasons.push(`skipped ${name}: ${why}`);
    return { task, agent, kind, reason: reasons.join('; ') };
  };
  const usable = (a, t) => Boolean(a) && !busy.has(a) && !c.out.has(a) && c.canRun(a) && a !== t.runFailures?.lastAgent && !blocked(a);
  const usageReasons = (task, agents) => [...new Set(agents)]
    .filter((agent) => agent && agent !== task.runFailures?.lastAgent && !c.out.has(agent) && blocked(agent) && c.canRun(agent))
    .map((agent) => [agent, blocked(agent)]);
  const explainUsage = (task, agents) => {
    if (!c.waiting) return;
    const reasons = usageReasons(task, agents);
    if (reasons.length) c.waiting.set(task.id, reasons.map(([agent, why]) => `${agent}: ${why}`).join('; '));
  };
  for (const t of [...tasks].sort(compareTasks)) {
    if (skipReason(t, c)) continue;
    const ph = phaseOf(t);
    if (t.review || ph === 'review') {
      const info = reviewWork(t);
      const ok = (a) => usable(a, t) && a !== info.author;
      const chosen = preferredReviewer(info, c.reviewers?.[t.project], c.out);
      const candidates = rank(order.filter((a) => a !== info.author), t, info.author);
      const considered = [chosen, ...candidates.map(({ agent }) => agent)];
      if (c.routing && c.routing.otherVendorReviewer !== false) {
        const other = [{ agent: chosen, reason: 'configured phase reviewer' }, ...candidates]
          .find(({ agent }) => ok(agent) && differentVendor(agent, info.author));
        if (other) return result(t, other.agent, 'review', `different vendor from ${info.author}; ${other.reason}`, considered);
      }
      // The chosen reviewer gets it; if it's busy, the review waits for it. Only if it can't do it
      // at all (out, not on this computer, did the work, or just failed) does another AI.
      if (chosen && c.canRun(chosen) && chosen !== t.runFailures?.lastAgent && !blocked(chosen)) {
        if (ok(chosen)) return result(t, chosen, 'review', 'configured phase reviewer');
        continue;
      }
      const next = candidates.find(({ agent }) => ok(agent));
      if (next) return result(t, next.agent, 'review', next.reason, considered);
      explainUsage(t, considered);
      continue;
    }
    // One job writing in a project folder at a time (uncommitted files, git's lock).
    if (writing.has(c.folders[t.project])) continue;
    const kind = t.returnedTo ? 'rework' : 'work';
    // Work for a particular AI (sent back to it by a review, or sent to it with hub ask) stays
    // with it, as in pickNext, unless it's out of usage or its last run here just failed.
    const worker = t.returnedTo || t.assignee || null;
    if (worker && !c.out.has(worker) && worker !== t.runFailures?.lastAgent && !blocked(worker)) {
      if (usable(worker, t)) return result(t, worker, kind, t.returnedTo ? 'returned for rework' : 'assigned worker');
      continue;
    }
    const candidates = rank([c.devRunner, ...order], t);
    const considered = [worker, ...candidates.map(({ agent }) => agent)];
    const next = candidates.find(({ agent }) => usable(agent, t));
    if (next) {
      const reason = next.reason === 'fallback order' && next.agent === c.devRunner
        ? 'preferred development runner' : next.reason;
      return result(t, next.agent, kind, reason, considered);
    }
    explainUsage(t, considered);
  }
  return null;
}

/**
 * Starts the next jobs (up to the limit) and returns { started, notes }. Never throws: problems
 * become notes for the command that called it. Does nothing on the online hub.
 */
export async function dispatch(hub, { project = null, allowTask = null, now = hub.now(), env = process.env, computer = os.hostname(), config = readConfig() || {},
  canRun = (a) => canRunHere(a, { env }), spawnFn, alive = pidAlive, readUsage = readAllUsage } = {}) {
  const started = [];
  const notes = [];
  const tried = new Set();
  if (env.HUB_CLOUD === '1' || env.HUB_NO_DISPATCH === '1') return { started, notes };
  // Paused by the user (hub pause): no new jobs on this computer until hub resume.
  if (config.paused) return { started, notes, paused: true };
  try {
    const folders = config.projectFolders || {};
    const maxJobs = Number(config.maxJobs) || DEFAULT_MAX_JOBS;
    const devRunner = config.devRunner || DEFAULT_DEV_RUNNER;
    const liveOpts = { computer, alive };
    const live = (run) => hub.liveRun(run, now, liveOpts);
    const [out, order] = await Promise.all([hub.outAgents(now), hub.agentOrder()]);
    // Jobs on this computer that ended without moving their task on: failed runs.
    for (const t of await hub.openTasks()) {
      if (t.run && (t.run.computer || computer) === computer && !live(t.run)) {
        await hub.runFailed(t.id, t.run, t.run.pid ? 'its process ended' : "it didn't start");
        notes.push(`${t.run.agent}'s job on ${t.id} ended without moving it on; it will go to another AI.`);
      }
    }
    const routing = config.routing && typeof config.routing === 'object' ? config.routing : null;
    let usage;
    const waiting = new Map();
    for (let round = 0; round < maxJobs + 3 && started.length < maxJobs; round++) {
      const tasks = await hub.openTasks(); // every project: the limits are for this whole computer
      const running = tasks.filter((t) => t.run && (t.run.computer || computer) === computer && live(t.run))
        .map((t) => ({ agent: t.run.agent, project: t.project, kind: t.run.kind }));
      const reviewers = {};
      const loops = new Set();
      for (const p of new Set(tasks.map((t) => t.project))) {
        const pr = await hub.getProject(p);
        reviewers[p] = pr?.reviewers || {};
        if (pr?.loop) loops.add(p);
      }
      // A task started in this call is never started again in it, even if its job ended at once
      // (that's a failed run for the next dispatch to count, not a reason to try again now).
      const done = new Set([...started.map((j) => j.task), ...tried]);
      const candidates = (project ? tasks.filter((t) => t.project === project) : tasks).filter((t) => !done.has(t.id));
      const context = { out, order, reviewers, loops, allowTask, canRun, running, maxJobs, devRunner, folders, live, stale: (t) => hub.isStale(t, now), routing };
      if (usesUsage(routing) && !usage && nextJob(candidates, context)) {
        usage = routingUsage(await readUsage({ now }), now);
      }
      const job = nextJob(candidates, { ...context, usage, waiting });
      if (!job) break;
      const { task, agent, kind, reason } = job;
      tried.add(task.id);
      const leased = await hub.takeRun(task.id, { agent, kind, computer, expect: { status: task.status, phase: phaseOf(task), review: Boolean(task.review) } }, liveOpts);
      if (!leased) continue; // someone else got there first; look again
      try {
        const r = startJob({ agent, task: leased, dir: folders[task.project], kind, spawnFn, now });
        await hub.runStarted(task.id, { pid: r.pid, log: r.log });
        started.push({ task: task.id, agent, kind, reason, log: r.log });
      } catch (e) {
        await hub.runFailed(task.id, leased.run, `couldn't start: ${e.message}`);
        notes.push(`Couldn't start ${agent} on ${task.id}: ${e.message}`);
      }
    }
    for (const [id, why] of waiting) {
      if (!tried.has(id)) notes.push(`${id} is waiting on usage: ${why}`);
    }
  } catch (e) {
    notes.push(`The hub couldn't start the next AI job: ${e.message}`);
  }
  return { started, notes };
}

/** Why each open task isn't being started (for hub run). */
export async function explainQueue(hub, { project = null, now = hub.now(), computer = os.hostname(), config = readConfig() || {}, alive = pidAlive } = {}) {
  const folders = config.projectFolders || {};
  const out = await hub.outAgents(now);
  const live = (run) => isLive(run, { now: now.getTime(), staleMs: hub.staleMs, computer, alive });
  const tasks = (await hub.openTasks()).filter((t) => !project || t.project === project);
  const loops = new Set();
  for (const p of new Set(tasks.map((t) => t.project))) {
    if ((await hub.getProject(p))?.loop) loops.add(p);
  }
  return tasks.map((t) => ({ id: t.id, title: t.title, why: skipReason(t, { folders, loops, out, live, stale: (x) => hub.isStale(x, now) }) }));
}
