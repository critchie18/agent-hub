import os from 'node:os';
import { restrictedGitHubMode } from './github-mode.js';
import { phaseOf, reviewWork, preferredReviewer, compareTasks, taskStopReason, reviewBreakerReason, approvalReason, needsDeployApproval } from './store.js';
import { canRun as canRunHere, RUNNERS, startJob, localSignInCheck } from './delegate.js';
import { readConfig, reviewLimits } from './config.js';
import { readAllUsage } from './usage.js';
import { differentVendor, rankAgents, routingUsage, usageBlock, usesUsage } from './routing.js';
import { isLive, pidAlive } from './runs.js';
import { GitHub, parseRepo } from './github.js';
import { execFileSync } from 'node:child_process';
import { PACKET_FAILURE, buildReviewPacket, prLinks, reviewPacketSettings } from './review-packet.js';
import { hubDir } from './config.js';
import { toDate } from './time.js';
import path from 'node:path';
import fs from 'node:fs';
import { createSignInCheck, detectCiOrCloud, runnerConfigBlock, runnerGuardBlock } from './signin-guard.js';
import { NO_JOBS, REAL_JOBS, jobSettings } from './jobs.js';
import { HubError } from './errors.js';

/**
 * The automated dev loop (AH-0013): after a task changes, the hub starts the right AI on the next
 * step: a review, rework after a review, or the next phase's work. Plan and spec:
 * docs/plans/AH-0013-automated-dev-loop.md, docs/specs/AH-0013-automated-dev-loop.md.
 */

export const DEFAULT_ORDER = ['claude', 'codex', 'antigravity', 'grok', 'muse'];
export const DEFAULT_MAX_JOBS = 2;
export const DEFAULT_DEV_RUNNER = 'codex';

export const DEFAULT_RUN = Object.freeze({ agentsMayStartOne: false });

/** AH-0218: the "run" settings in config.json, checked. */
export function runSettings(config) {
  const run = config?.run;
  if (run !== undefined && run !== null && (typeof run !== 'object' || Array.isArray(run))) {
    throw new HubError('The "run" setting in ~/.agent-hub/config.json must be an object, e.g. { "agentsMayStartOne": false }.');
  }
  const v = run?.agentsMayStartOne ?? DEFAULT_RUN.agentsMayStartOne;
  if (typeof v !== 'boolean') throw new HubError(`run.agentsMayStartOne in ~/.agent-hub/config.json must be true or false (default false), not ${JSON.stringify(v)}.`);
  return { agentsMayStartOne: v };
}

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
  const stopped = taskStopReason(t, c.limits || reviewLimits());
  if (stopped) return stopped;
  const packetWait = c.packetWait?.(t);
  if (packetWait) return packetWait;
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
  // A job hub can't place (an unregistered process) holds its AI, not a folder.
  const writing = new Set(c.running.filter((r) => r.kind !== 'review' && r.project).map((r) => c.folders[r.project] || r.project));
  const order = c.order?.length ? c.order : DEFAULT_ORDER;
  const blocked = (a) => usageBlock(a, c.routing, c.usage);
  const guard = (a) => (c.guard ? c.guard(a) : null);
  const rank = (agents, t, excluded) => c.routing
    ? rankAgents(agents, t, c.routing, c.usage, (a) => a !== excluded && Object.hasOwn(RUNNERS, a))
    : agents.map((agent) => ({ agent, reason: 'fallback order' }));
  const result = (task, agent, kind, reason, skipped = []) => {
    const window = c.usage?.get(agent);
    const reasons = [reason];
    if (window) reasons.push(`${window.name} is ${window.usedPercent}% used`);
    for (const [name, why] of guardReasons(task, skipped)) reasons.push(`skipped ${name}: ${why}`);
    for (const [name, why] of usageReasons(task, skipped)) reasons.push(`skipped ${name}: ${why}`);
    return { task, agent, kind, reason: reasons.join('; ') };
  };
  const usable = (a, t) => Boolean(a) && !busy.has(a) && !c.out.has(a) && c.canRun(a) && !guard(a) && a !== t.runFailures?.lastAgent && !blocked(a);
  const guardReasons = (task, agents) => [...new Set(agents)]
    .filter((agent) => agent && agent !== task.runFailures?.lastAgent && !c.out.has(agent) && guard(agent))
    .map((agent) => [agent, guard(agent)]);
  const explainGuard = (task, agents) => {
    if (!c.guardSkipped) return;
    const reasons = guardReasons(task, agents);
    if (reasons.length) c.guardSkipped.set(task.id, reasons.map(([agent, why]) => `${agent}: ${why}`).join('; '));
  };
  const usageReasons = (task, agents) => [...new Set(agents)]
    .filter((agent) => agent && agent !== task.runFailures?.lastAgent && !c.out.has(agent) && blocked(agent) && c.canRun(agent) && !guard(agent))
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
      const excluded = (agent) => c.reviewBreakers?.has(agent);
      const ok = (a) => !excluded(a) && usable(a, t) && a !== info.author;
      const configured = preferredReviewer(info, c.reviewers?.[t.project], c.out);
      const chosen = excluded(configured) ? null : configured;
      const candidates = rank(order.filter((a) => a !== info.author && !excluded(a)), t, info.author);
      const considered = [chosen, ...candidates.map(({ agent }) => agent)];
      const interrupted = [...new Set([configured, ...order])]
        .filter((agent) => agent !== info.author && c.reviewBreakers?.has(agent))
        .map((agent) => reviewBreakerReason(agent, c.reviewBreakers.get(agent)));
      if (interrupted.length) c.reviewSkipped?.set(t.id, interrupted.join('; '));
      let otherVendors = [];
      if (c.routing?.otherVendorReviewer === true) {
        otherVendors = [{ agent: chosen, reason: 'configured phase reviewer' }, ...candidates]
          .filter(({ agent }) => differentVendor(agent, info.author));
        const index = otherVendors.findIndex(({ agent }) => ok(agent));
        if (index >= 0) {
          const { agent, reason } = otherVendors[index];
          return result(t, agent, 'review', `different vendor from ${info.author}; ${reason}`,
            otherVendors.slice(0, index).map((candidate) => candidate.agent));
        }
      }
      // The chosen reviewer gets it; if it's busy, the review waits for it. Only if it can't do it
      // at all (out, not on this computer, did the work, guard-blocked, or just failed) does another AI.
      if (chosen && c.canRun(chosen) && !guard(chosen) && chosen !== t.runFailures?.lastAgent && !blocked(chosen)) {
        if (ok(chosen)) return result(t, chosen, 'review', 'configured phase reviewer', otherVendors.map(({ agent }) => agent));
        continue;
      }
      const index = candidates.findIndex(({ agent }) => ok(agent));
      if (index >= 0) {
        const { agent, reason } = candidates[index];
        const skipped = [...otherVendors.map((candidate) => candidate.agent), ...considered.slice(0, index + 1)];
        return result(t, agent, 'review', reason, skipped);
      }
      explainUsage(t, considered);
      explainGuard(t, considered);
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
      if (guard(worker)) explainGuard(t, [worker]);
      continue;
    }
    const candidates = rank([c.devRunner, ...order], t);
    const considered = [worker, ...candidates.map(({ agent }) => agent)];
    const index = candidates.findIndex(({ agent }) => usable(agent, t));
    if (index >= 0) {
      const { agent, reason } = candidates[index];
      const selectedReason = reason === 'fallback order' && agent === c.devRunner
        ? 'preferred development runner' : reason;
      return result(t, agent, kind, selectedReason, considered.slice(0, index + 1));
    }
    explainUsage(t, considered);
    explainGuard(t, considered);
  }
  return null;
}

// Resolve sign-in only for contenders that already pass the synchronous scheduler.
// A failed probe removes that contender before a job is returned or leased.
async function selectJob(tasks, context, { guard, checked, env, config, check }) {
  const ready = { ...context, guard: (agent) => guard(agent) || checked.get(agent) };
  for (;;) {
    const job = nextJob(tasks, ready);
    if (!job || checked.has(job.agent)) return job;
    checked.set(job.agent, await runnerGuardBlock(job.agent, { env, config, check }));
  }
}

/** The project's own GitHub repository: its hub link, else its folder's origin remote (read-only git). */
export function projectRepos(linked, folder, origin = (dir) => execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })) {
  if (linked) return [linked];
  try {
    const repo = folder && parseRepo(origin(folder).trim());
    return repo ? [repo.toLowerCase()] : [];
  } catch {
    return [];
  }
}

/**
 * Starts the next jobs (up to the limit) and returns { started, notes }. Never throws: problems
 * become notes for the command that called it. Does nothing on the online hub.
 */
export async function dispatch(hub, { project = null, allowTask = null, only = null, now = hub.now(), env = process.env, computer = os.hostname(), config,
  canRun, spawnFn, alive = pidAlive, maintenance = false, readUsage = readAllUsage,
  runSignIn, github = null, jobs = null } = {}) {
  const started = [];
  const notes = [];
  const reaped = [];
  const tried = new Set();
  const result = { started, notes, ...(maintenance ? { reaped } : {}) };
  const read = () => config || readConfig() || {};
  const githubMode = restrictedGitHubMode(env.HUB_GITHUB);
  const disabled = env.HUB_NO_DISPATCH === '1';
  if (detectCiOrCloud(env).length || (disabled && !maintenance)) return result;
  if (read().paused && !maintenance) return { ...result, paused: true };
  const limits = reviewLimits(read());
  let unlock;
  try {
    unlock = await hub.takeDispatchLock(computer, pidAlive);
    if (!unlock) {
      notes.push('Another dispatch is in progress on this computer.');
      return result;
    }
    const liveOpts = { computer, alive };
    const live = (run) => hub.liveRun(run, now, liveOpts);
    const shouldReap = (run) => (maintenance || (run.computer || computer) === computer) && !live(run);
    for (const t of await hub.openTasks()) {
      if (!t.run || !shouldReap(t.run)) continue;
      const remote = t.run.computer && t.run.computer !== computer;
      const reason = remote || alive(t.run.pid) ? 'its run lease expired' : t.run.pid ? 'its process ended' : "it didn't start";
      if (await hub.runFailed(t.id, t.run, reason, shouldReap, limits)) {
        reaped.push(t.id);
        const parked = (t.runFailures?.count || 0) + 1 >= limits.failedRuns;
        notes.push(`${t.run.agent}'s job on ${t.id} ended without moving it on${parked ? '; the task reached its retry limit and is parked' : ''}.`);
      }
    }
    const settings = read();
    if (settings.paused) {
      result.paused = true;
      return result;
    }
    if (disabled) return result;
    const folders = settings.projectFolders || {};
    const maxJobs = Number(settings.maxJobs) || DEFAULT_MAX_JOBS;
    const devRunner = settings.devRunner || DEFAULT_DEV_RUNNER;
    const [out, order] = await Promise.all([hub.outAgents(now), hub.agentOrder()]);
    const routing = settings.routing && typeof settings.routing === 'object' ? settings.routing : null;
    const canRunFn = canRun || ((a) => canRunHere(a, { env, config: settings }));
    const checked = new Map();
    const check = runSignIn ? createSignInCheck(runSignIn, { env }) : localSignInCheck(env);
    const guard = (agent) => runnerConfigBlock(agent, { env, config: settings });
    let usage;
    const waiting = new Map();
    const guardSkipped = new Map();
    // AH-0219: an AI is busy while any process of its job lives, not only while its task holds a lease.
    // Jobs started by a test's fake spawn function aren't real processes, so they aren't registered or scanned.
    const jobSet = jobSettings(settings);
    const jobSource = jobs || (spawnFn ? NO_JOBS : REAL_JOBS);
    // AH-0218: hub run <id> may start only that task, once, past the loop switch; every other check applies.
    if (only) allowTask = only;
    const startLimit = only ? 1 : maxJobs;
    for (let round = 0; round < maxJobs + 3 && started.length < startLimit; round++) {
      const tasks = await hub.openTasks(); // every project: the limits are for this whole computer
      const leases = tasks.filter((t) => t.run && (t.run.computer || computer) === computer && live(t.run))
        .map((t) => ({ agent: t.run.agent, project: t.project, kind: t.run.kind, pid: t.run.pid ?? null }));
      const scan = jobSource.scan(jobSet);
      if (round === 0) for (const problem of scan.problems) notes.push(`Job count: ${problem}.`);
      if (scan.allBusy) break;
      const leasePids = new Set(leases.map((r) => r.pid).filter(Boolean));
      const running = [...leases, ...scan.jobs.filter((j) => !leasePids.has(j.pid))
        .map((j) => ({ agent: j.agent, project: j.project, kind: j.kind, pid: j.pid, lingering: true }))];
      const reviewers = {};
      const loops = new Set();
      const repos = {};
      for (const p of new Set(tasks.map((t) => t.project))) {
        const pr = await hub.getProject(p);
        reviewers[p] = pr?.reviewers || {};
        if (pr?.loop) loops.add(p);
        if (pr?.github?.repo) repos[p] = String(pr.github.repo).toLowerCase();
      }
      // A review whose pull request couldn't be copied waits before it's tried again (AH-0190).
      const packet = reviewPacketSettings(settings);
      const packetWait = (t) => {
        const f = t.runFailures;
        if (!f?.why?.startsWith(PACKET_FAILURE)) return null;
        const at = toDate(f.at);
        const left = at ? packet.retryMinutes * 60_000 - (now.getTime() - at.getTime()) : 0;
        return left > 0 ? `its pull request couldn't be read; trying again in ${Math.ceil(left / 60_000)} min (${f.why})` : null;
      };
      // A task started in this call is never started again in it, even if its job ended at once
      // (that's a failed run for the next dispatch to count, not a reason to try again now).
      const done = new Set([...started.map((j) => j.task), ...tried]);
      const candidates = (only ? tasks.filter((t) => t.id === only) : project ? tasks.filter((t) => t.project === project) : tasks).filter((t) => !done.has(t.id));
      const reviewBreakers = await hub.reviewBreakers?.();
      const context = { out, order, reviewers, loops, allowTask, canRun: canRunFn, running, maxJobs, devRunner, folders, live, stale: (t) => hub.isStale(t, now), routing, limits, reviewBreakers, packetWait };
      // An available slot can still need usage data when the assigned runner is busy.
      if (usesUsage(routing) && !usage && running.length < maxJobs && candidates.some((task) => !skipReason(task, context))) {
        try {
          const rows = await readUsage({ now, clock: () => hub.now(), config: settings });
          usage = routingUsage(rows, hub.now(), settings);
        } catch (e) {
          usage = new Map();
          notes.push(`Couldn't read usage for routing: ${e.message}`);
        }
      }
      const job = await selectJob(candidates, { ...context, usage, waiting, guardSkipped },
        { guard, checked, env, config: settings, check });
      if (!job || read().paused) break;
      const { task, agent, kind, reason } = job;
      tried.add(task.id);
      const leased = await hub.takeRun(task.id, { agent, kind, computer, githubMode, limits, expect: { status: task.status, phase: phaseOf(task), review: Boolean(task.review) } }, liveOpts);
      if (!leased) continue; // someone else got there first; look again
      // A review of a task with a GitHub pull request gets a read-only copy of it first (AH-0190).
      // If the copy can't be made, the review doesn't start: no AI usage is spent on a review that
      // can't verify anything, and it isn't counted against the reviewer.
      let jobPacket = null;
      if (kind === 'review' && prLinks(leased).length) {
        if (!packet.enabled) {
          jobPacket = { disabled: true };
        } else {
          try {
            const built = await buildReviewPacket({
              task: leased, agent, stamp: now.toISOString().replace(/[:.]/g, '-'), runsDir: path.join(hubDir(), 'runs'),
              gh: github || (github = new GitHub()), settings: packet, allowedRepos: projectRepos(repos[task.project], folders[task.project]),
            });
            jobPacket = { dir: built.dir, prs: built.prs };
          } catch (e) {
            await hub.runFailed(task.id, leased.run, e.message, undefined, limits, { breaker: false });
            notes.push(`Didn't start ${agent}'s review of ${task.id}: ${e.message}`);
            continue;
          }
        }
      }
      try {
        const r = startJob({ agent, task: leased, dir: folders[task.project], kind, spawnFn, now, env, config: settings, packet: jobPacket });
        if (jobSet.countProcesses) {
          try {
            jobSource.record({ agent, task: task.id, project: task.project, kind, pid: r.pid, startedAt: now, log: r.log });
          } catch (e) {
            notes.push(`Couldn't add ${agent}'s job on ${task.id} to the job register (${e.message}); ${jobSet.countUnregistered ? 'the process scan still counts it' : 'turn jobs.countUnregistered back on so it is counted'}.`);
          }
        }
        const recorded = await hub.runStarted(task.id, { pid: r.pid, log: r.log, packet: jobPacket }, leased.run);
        // Without its recorded PR copy, hub couldn't hold the verdict to the pinned commit, so the job stops.
        if (jobPacket?.prs && recorded === false) {
          try { process.kill(r.pid); } catch { /* already gone */ }
          throw new Error('its run lease changed before the PR copy was recorded');
        }
        started.push({ task: task.id, agent, kind, reason, log: r.log });
      } catch (e) {
        if (jobPacket?.dir) {
          try { fs.rmSync(jobPacket.dir, { recursive: true, force: true }); } catch { /* best effort; AH-0210 prunes */ }
        }
        await hub.runFailed(task.id, leased.run, `couldn't start: ${e.message}`, undefined, limits);
        if (maintenance) result.failed = true;
        notes.push(`Couldn't start ${agent} on ${task.id}: ${e.message}`);
      }
    }
    for (const [id, why] of waiting) {
      if (!tried.has(id)) notes.push(`${id} is waiting on usage: ${why}`);
    }
    for (const [id, why] of guardSkipped) {
      if (!tried.has(id)) notes.push(`${id} refused to start: ${why}`);
    }
  } catch (e) {
    if (maintenance) result.failed = true;
    notes.push(`The hub couldn't start the next AI job: ${e.message}`);
  } finally {
    if (unlock) {
      try { await unlock(); } catch (e) {
        if (maintenance) result.failed = true;
        notes.push(`Couldn't release the dispatch lock: ${e.message}`);
      }
    }
  }
  return result;
}

/** Why each open task isn't being started (for hub run). */
export async function explainQueue(hub, { project = null, allowTask = null, now = hub.now(), computer = os.hostname(),
  config = readConfig() || {}, alive = pidAlive, env = process.env, canRun, runSignIn,
  readUsage = readAllUsage,
} = {}) {
  const folders = config.projectFolders || {};
  const [out, order, tasks, reviewBreakers] = await Promise.all([
    hub.outAgents(now), hub.agentOrder(), hub.openTasks(), hub.reviewBreakers?.(),
  ]);
  const live = (run) => isLive(run, { now: now.getTime(), staleMs: hub.staleMs, computer, alive });
  const running = tasks.filter((t) => (!t.run?.computer || t.run.computer === computer) && live(t.run))
    .map((t) => ({ agent: t.run.agent, project: t.project, kind: t.run.kind }));
  const loops = new Set();
  const reviewers = {};
  const candidates = tasks.filter((t) => !project || t.project === project);
  for (const p of new Set(candidates.map((t) => t.project))) {
    const pr = await hub.getProject(p);
    if (pr?.loop) loops.add(p);
    reviewers[p] = pr?.reviewers || {};
  }
  const context = {
    folders, loops, allowTask, out, live, stale: (t) => hub.isStale(t, now), reviewers, order, running,
    canRun: canRun || ((a) => canRunHere(a, { env, config })),
    devRunner: config.devRunner || DEFAULT_DEV_RUNNER,
    maxJobs: Number(config.maxJobs) || DEFAULT_MAX_JOBS,
    routing: config.routing, limits: reviewLimits(config), reviewBreakers,
  };
  const local = !detectCiOrCloud(env).length;
  if (local && usesUsage(context.routing) && candidates.some((t) => !skipReason(t, context))) {
    try {
      const rows = await readUsage({ now, clock: () => hub.now(), config });
      context.usage = routingUsage(rows, hub.now(), config);
    } catch {
      // Dispatch reports usage read failures. Queue explanations still work without quota data.
    }
  }
  const guard = (agent) => runnerConfigBlock(agent, { env, config });
  const checked = new Map();
  const check = runSignIn ? createSignInCheck(runSignIn, { env }) : localSignInCheck(env);
  const queue = [];
  for (const t of candidates) {
    let why = skipReason(t, context);
    if (!why && local) {
      const guardSkipped = new Map();
      const reviewSkipped = new Map();
      const job = await selectJob([t], { ...context, guardSkipped, reviewSkipped }, { guard, checked, env, config, check });
      if (!job) why = [reviewSkipped.get(t.id), guardSkipped.get(t.id)].filter(Boolean).join('; ') || null;
    }
    queue.push({ id: t.id, title: t.title, why });
  }
  return queue;
}
