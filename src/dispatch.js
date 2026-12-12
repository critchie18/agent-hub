import os from 'node:os';
import { folderMissing, recordDispatchOutages, signInFix, canRecordOutages } from './outages.js';
import { restrictedGitHubMode } from './github-mode.js';
import { phaseOf, reviewWork, preferredReviewer, compareTasks, taskStopReason, reviewBreakerReason, approvalReason, needsDeployApproval, hasAskRunGrant } from './store.js';
import { localRunnerBlock, RUNNERS, startJob, jobFiles, localSignInCheck } from './delegate.js';
import { hubDir, readConfig, reviewLimits } from './config.js';
import { readAllUsage } from './usage.js';
import { detectUsageLimit, limitHoldUntil, readLogTail } from './usage-limit.js';
import { applyAllowances, rankAgents, routingUsage, usageBlock, usesUsage } from './routing.js';
import { DEFAULT_AGENT_KINDS, agentKindsSettings, jobKindOf, kindRefusal } from './agent-kinds.js';
import { rolesNeedUsage, rolesSettings } from './roles.js';
import { ALLOWANCES, allowanceOf, modelsSettings, whenOutModel } from './models.js';
import { isLive, pidAlive } from './runs.js';
import { GitHub, parseRepo } from './github.js';
import { PACKET_FAILURE, buildReviewPacket, prLinks, reviewPacketSettings } from './review-packet.js';
import { inspectReviewPrs, isReviewPostingLive, postPendingReviewToPrs, reviewRunSettings } from './review-runs.js';
import { toDate } from './time.js';
import path from 'node:path';
import { RUNNER_ORDER, createSignInCheck, detectCiOrCloud, runnerConfigBlock, runnerGuardBlock } from './signin-guard.js';
import { readOriginUrl } from './gitread.js';
import { jobSettings, jobSnapshot, packetRunsDir, runAsSetting, newRunId, canonicalFolder, writeReservation, updateReservation, removeReservation } from './jobs.js';
import { DEFAULT_MAX_PARALLEL, parallelCapSettings } from './settings.js';
import { launchSupervisor, dispatchLock } from './supervisor-launch.js';
import { HubError } from './errors.js';
import { resolveLocalRunner } from './runas.js';
import { builderOf, cloudBuildSkipReason, crossVendorCheck, safeReviewSettings, safeRouteSettings } from './workflow.js';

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
  const cloud = cloudBuildSkipReason(t, c.route);
  if (cloud) return cloud;
  if (c.live(t.run)) return `${t.run.agent} is already on it`;
  const askAuthorized = hasAskRunGrant(t) && (!t.askRun.runId || c.reaping?.has(t.id));
  if (!c.loops?.has(t.project) && t.id !== c.allowTask && !askAuthorized) {
    return `the automated loop is off for project "${t.project}" (turn it on: hub loop on)`;
  }
  const approval = approvalReason(t);
  if (approval) return `waiting for the user to approve it (${approval})`;
  if (needsDeployApproval(t)) return `ready to deploy, waiting for your OK (hub task approve ${t.id} deploy)`;
  if (!c.folders[t.project]) return `this computer doesn't know the folder of project "${t.project}" (run any hub command in it once)`;
  // GH-52: a recorded folder that is gone fails every job there, so say so instead of trying.
  if (c.missingFolder?.(t.project)) return `the folder of project "${t.project}" is missing on this computer (${c.folders[t.project]}); put it back or run  hub project move ${t.project} <folder>`;
  if (t.waitingOn?.length) return `waiting for the user to answer ${t.waitingOn.join(', ')}`;
  const stopped = taskStopReason(t, c.limits || reviewLimits());
  if (stopped) return stopped;
  if (t.pendingReviewPost) {
    return isReviewPostingLive(t.pendingReviewPost, c.now)
      ? `waiting for ${t.pendingReviewPost.by}'s review verdict to finish posting to GitHub`
      : `waiting to retry posting ${t.pendingReviewPost.by}'s review verdict to GitHub`;
  }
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
  const counts = new Map();
  for (const job of c.running) counts.set(job.agent, (counts.get(job.agent) || 0) + 1);
  const atCap = (agent) => (counts.get(agent) || 0) >= (c.caps?.[agent] ?? DEFAULT_MAX_PARALLEL);
  // A process without a known project holds its AI and computer slots.
  const writing = new Set(c.running.filter((job) => job.kind !== 'review' && (job.folder || job.project))
    .map((job) => job.folder || canonicalFolder(c.folders[job.project] || job.project)));
  const capacity = (task, agent, kind) => {
    let reason;
    if (atCap(agent)) {
      const cap = c.caps?.[agent] ?? DEFAULT_MAX_PARALLEL;
      reason = `waiting on ${agent} at maxParallel capacity (${counts.get(agent)}/${cap})`;
    } else if (c.allBusy) {
      reason = c.allBusy;
    } else if (c.running.length >= c.maxJobs) {
      reason = `waiting at maxJobs capacity (${c.running.length}/${c.maxJobs})`;
    } else if (kind !== 'review' && writing.has(canonicalFolder(c.folders[task.project]))) {
      reason = 'waiting for the writer in this project folder';
    }
    if (reason) c.reasons?.set(task.id, reason);
    return reason;
  };
  const order = c.order?.length ? c.order : DEFAULT_ORDER;
  const blocked = (a) => usageBlock(a, c.routing, c.usage);
  const guard = (a) => (c.guard ? c.guard(a) : null);
  // AH-0191: an AI never gets a job of a kind its agents.<ai>.kinds setting leaves out (Muse: triage, research).
  const kindBlock = (a, t, type) => kindRefusal(a, jobKindOf(t, type), c.kinds || DEFAULT_AGENT_KINDS);
  // GH-351: primary roles (roles.primary) put the first-choice AIs for the step first.
  const roles = c.roles || rolesSettings({});
  const rank = (agents, t, excluded, type = 'work', ok = () => true) => rankAgents(agents, t, c.routing || {}, c.usage,
    (a) => a !== excluded && Object.hasOwn(RUNNERS, a) && ok(a), { primary: roles.primary, type });
  // roles.whenBusy "wait": a first-choice AI that could take the job but is busy holds it.
  const waitsForBusy = (task, ranked, type) => {
    if (roles.whenBusy !== 'wait') return false;
    const first = ranked.find(({ agent }) => available(agent, task, type));
    if (!first?.primary || !atCap(first.agent)) return false;
    capacity(task, first.agent, type);
    return true;
  };
  // GH-352 models.whenLimited "wait": a first-choice AI that is out of usage (or near its reserve)
  // holds its step until its usage resets, instead of the step going to the next AI.
  const waitsForLimit = (task, ranked, type) => {
    if (c.models?.whenLimited !== 'wait') return false;
    const first = ranked.find(({ agent }) => agent && c.canRun(agent) && !guard(agent) && !kindBlock(agent, task, type));
    if (!first?.primary) return false;
    const why = c.out.has(first.agent) ? 'out of usage' : blocked(first.agent);
    if (!why) return false;
    c.reasons?.set(task.id, `waiting for ${first.agent}, the first choice for this step, to have usage again (${why}; models.whenLimited is wait)`);
    return true;
  };
  const result = (task, agent, kind, reason, skipped = []) => {
    if (capacity(task, agent, kind)) return null;
    const window = c.usage?.get(agent);
    const reasons = [reason];
    const second = c.second?.get(agent);
    if (second) reasons.push(`on ${second.model}, because ${second.reason}`);
    if (window) reasons.push(`${window.name} is ${window.usedPercent}% used`);
    for (const [name, why] of guardReasons(task, skipped, kind)) reasons.push(`skipped ${name}: ${why}`);
    for (const [name, why] of usageReasons(task, skipped, kind)) reasons.push(`skipped ${name}: ${why}`);
    return { task, agent, kind, reason: reasons.join('; ') };
  };
  // GH-355: an interrupted review job is retried by the SAME AI (t.reviewRetry.agent), whereas work jobs switch AIs.
  const allowFailedAgent = (a, t, type) => (type === 'review' && t.reviewRetry?.agent === a) || a !== t.runFailures?.lastAgent;
  const available = (a, t, type) => Boolean(a) && !c.out.has(a) && c.canRun(a) && !guard(a) && !kindBlock(a, t, type) && allowFailedAgent(a, t, type) && !blocked(a);
  const usable = (agent, task, type) => available(agent, task, type) && !atCap(agent);
  const explainCapacity = (task, agents, kind) => {
    const agent = agents.find((name) => available(name, task, kind) && atCap(name));
    if (agent) capacity(task, agent, kind);
  };
  const refusal = (agent, task, type) => guard(agent) || kindBlock(agent, task, type);
  const guardReasons = (task, agents, type) => [...new Set(agents)]
    .filter((agent) => agent && allowFailedAgent(agent, task, type) && !c.out.has(agent) && refusal(agent, task, type))
    .map((agent) => [agent, refusal(agent, task, type)]);
  const explainGuard = (task, agents, type) => {
    if (!c.guardSkipped) return;
    const reasons = guardReasons(task, agents, type);
    if (reasons.length) c.guardSkipped.set(task.id, reasons.map(([agent, why]) => `${agent}: ${why}`).join('; '));
    // GH-52: which AIs this task waited for, so an AI that can't be reached shows the work it holds up.
    if (reasons.length) c.waitingOn?.set(task.id, { kind: type, agents: reasons.map(([agent]) => agent) });
  };
  const usageReasons = (task, agents, type) => [...new Set(agents)]
    .filter((agent) => agent && allowFailedAgent(agent, task, type) && !c.out.has(agent) && blocked(agent) && c.canRun(agent) && !refusal(agent, task, type))
    .map((agent) => [agent, blocked(agent)]);
  const explainUsage = (task, agents, type) => {
    if (!c.waiting) return;
    const reasons = usageReasons(task, agents, type);
    if (reasons.length) c.waiting.set(task.id, reasons.map(([agent, why]) => `${agent}: ${why}`).join('; '));
  };
  for (const t of [...tasks].sort(compareTasks)) {
    const skipped = skipReason(t, c);
    if (skipped) {
      c.reasons?.set(t.id, skipped);
      continue;
    }
    if (c.activeTasks?.has(t.id)) {
      c.reasons?.set(t.id, 'waiting for its previous local run to exit');
      continue;
    }
    const ph = phaseOf(t);
    if (t.review || ph === 'review') {
      const info = reviewWork(t);
      // GH-351: a different company always reviews code; review.crossVendor only covers other steps' work.
      const crossVendor = c.review?.crossVendor !== false || info.work === 'dev';
      // An AI whose job would run on another company's model (Antigravity on its plan's Claude
      // models, c.second) reviews as that company.
      const companies = (a) => crossVendorCheck({
        builder: info.author || (info.work === 'dev' ? builderOf(t) : null),
        builderVendor: info.authorVendor,
        builderVendors: info.authorVendors,
        reviewer: a,
        reviewerVendor: c.second?.get(a)?.vendor || null,
        customMap: c.review?.githubReviewerVendors,
      });
      const sameVendor = (a) => Boolean(crossVendor && a && companies(a).sameVendor);
      const excluded = (agent) => c.reviewBreakers?.has(agent) || sameVendor(agent) || Boolean(kindBlock(agent, t, 'review'));
      const ok = (a) => !excluded(a) && usable(a, t, 'review') && a !== info.author;
      // GH-355: an interrupted review stays with the first AI for its retry; a second AI never takes it.
      const retryAgent = t.reviewRetry?.agent;
      if (retryAgent && retryAgent !== info.author && !excluded(retryAgent) && !c.out.has(retryAgent)) {
        if (c.canRun(retryAgent) && !refusal(retryAgent, t, 'review') && !blocked(retryAgent)) {
          if (ok(retryAgent)) {
            const job = result(t, retryAgent, 'review', 'retrying interrupted review');
            if (job) return job;
          } else {
            explainCapacity(t, [retryAgent], 'review');
          }
          continue;
        }
        explainUsage(t, [retryAgent], 'review');
        explainGuard(t, [retryAgent], 'review');
        if (!c.reasons?.has(t.id) && !c.waiting?.has(t.id) && !c.guardSkipped?.has(t.id)) {
          c.reasons?.set(t.id, `waiting for ${retryAgent} to retry its interrupted review`);
        }
        continue;
      }
      const configured = preferredReviewer(info, c.reviewers?.[t.project], c.out);
      const chosen = excluded(configured) ? null : configured;
      const candidates = rank(order.filter((a) => a !== info.author && !excluded(a)), t, info.author, 'review', (a) => !excluded(a));
      const considered = [chosen, ...candidates.map(({ agent }) => agent)];
      const interrupted = [...new Set([configured, ...order])]
        .filter((agent) => agent !== info.author && c.reviewBreakers?.has(agent))
        .map((agent) => reviewBreakerReason(agent, c.reviewBreakers.get(agent)));
      if (configured && kindBlock(configured, t, 'review')) interrupted.push(`skipped the configured reviewer: ${kindBlock(configured, t, 'review')}`);
      if (interrupted.length) c.reviewSkipped?.set(t.id, interrupted.join('; '));
      let otherVendors = [];
      if (c.routing?.otherVendorReviewer === true) {
        otherVendors = [{ agent: chosen, reason: 'configured phase reviewer' }, ...candidates]
          .filter(({ agent }) => agent && companies(agent).differentVendor);
        // roles.whenBusy applies here too: a busy first-choice primary reviewer holds the review.
        const others = otherVendors.filter(({ agent }) => agent && !excluded(agent) && agent !== info.author);
        if (waitsForLimit(t, others, 'review') || waitsForBusy(t, others, 'review')) continue;
        const index = otherVendors.findIndex(({ agent }) => ok(agent));
        if (index >= 0) {
          const { agent, reason } = otherVendors[index];
          const job = result(t, agent, 'review', `different vendor from ${info.author}; ${reason}`,
            otherVendors.slice(0, index).map((candidate) => candidate.agent));
          if (job) return job;
          continue;

        }
      }
      // The chosen reviewer gets it; if it's busy, the review waits for it. Only if it can't do it
      // at all (out, not on this computer, did the work, guard-blocked, or just failed) does another AI.
      if (chosen && c.canRun(chosen) && !refusal(chosen, t, 'review') && chosen !== t.runFailures?.lastAgent && !blocked(chosen)) {
        if (ok(chosen)) {
          const job = result(t, chosen, 'review', 'configured phase reviewer', otherVendors.map(({ agent }) => agent));
          if (job) return job;
        } else if (chosen !== info.author) explainCapacity(t, [chosen], 'review');
        continue;
      }
      const ranked = candidates.filter(({ agent }) => !excluded(agent) && agent !== info.author);
      if (waitsForLimit(t, ranked, 'review') || waitsForBusy(t, ranked, 'review')) continue;
      const index = candidates.findIndex(({ agent }) => ok(agent));
      if (index >= 0) {
        const { agent, reason } = candidates[index];
        const skipped = [...otherVendors.map((candidate) => candidate.agent), ...considered.slice(0, index + 1)];
        const job = result(t, agent, 'review', reason, skipped);
        if (job) return job;
        continue;
      }
      explainCapacity(t, considered.filter((agent) => agent !== info.author), 'review');
      explainUsage(t, considered, 'review');
      explainGuard(t, considered, 'review');
      continue;
    }
    const kind = t.returnedTo ? 'rework' : 'work';
    // Work for a particular AI (sent back to it by a review, or sent to it with hub ask) stays
    // with it, as in pickNext, unless it's out of usage or its last run here just failed.
    // A worker that may not take this kind of job (AH-0191) doesn't hold it: another AI does it.
    const worker = t.returnedTo || t.assignee || null;
    if (worker && !c.out.has(worker) && worker !== t.runFailures?.lastAgent && !blocked(worker) && !kindBlock(worker, t, kind)) {
      if (available(worker, t, kind)) {
        const job = result(t, worker, kind, t.returnedTo ? 'returned for rework' : 'assigned worker');
        if (job) return job;
      }
      if (guard(worker)) explainGuard(t, [worker], kind);
      continue;
    }
    const candidates = rank([c.devRunner, ...order], t, undefined, kind);
    const considered = [worker, ...candidates.map(({ agent }) => agent)];
    if (waitsForLimit(t, candidates, kind) || waitsForBusy(t, candidates, kind)) continue;
    const index = candidates.findIndex(({ agent }) => usable(agent, t, kind));
    if (index >= 0) {
      const { agent, reason } = candidates[index];
      const selectedReason = reason === 'fallback order' && agent === c.devRunner
        ? 'preferred development runner' : reason;
      const job = result(t, agent, kind, selectedReason, considered.slice(0, index + 1));
      if (job) return job;
      continue;
    }
    explainCapacity(t, considered, kind);
    explainUsage(t, considered, kind);
    explainGuard(t, considered, kind);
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
export function projectRepos(linked, folder, origin = (dir) => readOriginUrl(dir) || '') { // never runs git (AH-0266)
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
  runSignIn, verify, github = null, jobs = null, reasons = new Map() } = {}) {
  const verifyRunner = verify || ((spawnFn || runSignIn) && canRun
    ? (agent) => canRun(agent) ? { ok: true, executable: process.execPath, prefixArgs: [], identity: agent }
      : { ok: false, reason: 'not installed' }
    : resolveLocalRunner);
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
  let limits = reviewLimits(read());
  let unlock;
  try {
    unlock = await dispatchLock(hub, computer, Date.now() + 1500);
    if (!unlock) {
      notes.push('Another dispatch is in progress on this computer.');
      return result;
    }
    const sharedInit = hub.configWithShared ? await hub.configWithShared(read()) : read();
    limits = reviewLimits(sharedInit);
    const liveOpts = { computer, ...(alive !== pidAlive && { alive }) };
    const live = (run) => hub.liveRun(run, now, liveOpts);
    const occupancy = (tasks, settings) => snapshot(tasks, settings, {
      computer, live, jobs, alive, spawnFn, prune: true,
    });
    const initialTasks = await hub.openTasks();
    const initial = occupancy(initialTasks, read());
    const activeIds = new Set(initial.jobs.filter((job) => job.runId && !job.leaseLive).map((job) => job.runId));
    const shouldReap = (run) => (maintenance || (run.computer || computer) === computer)
      && !initial.allBusy && !activeIds.has(run.id) && !live(run);
    for (const t of initialTasks) {
      if (!t.run || !shouldReap(t.run)) continue;
      const remote = t.run.computer && t.run.computer !== computer;
      const reason = remote || alive(t.run.pid) ? 'its run lease expired' : t.run.pid ? 'its process ended' : "it didn't start";
      // A job that ended because its AI ran out of plan usage is a pause, not a failure.
      const limit = !remote && t.run.pid && !alive(t.run.pid) ? detectUsageLimit(readLogTail(t.run.log), now) : null;
      if (limit) {
        // An AI with a second allowance to use (models.perAi.<ai>.whenOut) is held only on the
        // allowance this job used; its jobs move to the other one meanwhile.
        const allowance = await pausedAllowance(hub, t.run, read());
        const hold = await limitHoldUntil(limit, t.run.agent, { now, allowance, readUsage: (o) => readUsage({ ...o, clock: () => hub.now(), config: read(), env }) });
        if (await hub.runPaused(t.id, t.run, { why: limit.message, until: hold.until, allowance }, shouldReap)) {
          reaped.push(t.id);
          notes.push(allowance
            ? `${t.run.agent} hit its ${allowance.label} usage limit on ${t.id}; that allowance is used up until ${hold.until.toISOString()} and the task goes back in the queue.`
            : `${t.run.agent} hit its usage limit on ${t.id}; it is out until ${hold.until.toISOString()} and the task goes to another AI.`);
        }
        continue;
      }
      if (t.pendingReviewPost) {
        if (await hub.runFailed(t.id, t.run, reason, shouldReap, limits)) {
          reaped.push(t.id);
          notes.push(`${t.run.agent}'s review job on ${t.id} ended after saving its verdict; the hub will retry posting it to GitHub.`);
        }
        continue;
      }
      if (await hub.runFailed(t.id, t.run, reason, shouldReap, limits)) {
        reaped.push(t.id);
        const cap = t.run.kind === 'review' ? (limits.reviewFailedRuns ?? limits.failedRuns) : limits.failedRuns;
        const parked = (t.runFailures?.count || 0) + 1 >= cap;
        notes.push(`${t.run.agent}'s job on ${t.id} ended without moving it on${parked ? '; the task reached its retry limit and is parked' : ''}.`);
      }
    }
    let settings = read();
    if (settings.paused) {
      result.paused = true;
      return result;
    }
    if (disabled) return result;

    // GH-355: retry posting any saved review verdicts whose PR comment failed or was interrupted,
    // without re-running the AI on the same commit.
    if (githubMode !== 'off' && githubMode !== 'defer' && hub.claimPendingReviewPost) {
      const pendingTasks = (reaped.length ? await hub.openTasks(undefined, { fresh: true }) : initialTasks)
        .filter((t) => (!only || t.id === only) && (!project || t.project === project))
        .filter((t) => t.pendingReviewPost && !initial.activeTasks.has(t.id) && !live(t.run))
        .filter((t) => !isReviewPostingLive(t.pendingReviewPost, now))
        .filter((t) => (t.pendingReviewPost.attempts || 0) < (limits.reviewFailedRuns ?? limits.failedRuns));
      const runCfg = reviewRunSettings(sharedInit);
      const pktCfg = reviewPacketSettings(settings);
      const folders = settings.projectFolders || {};
      for (const t of pendingTasks) {
        const claimed = await hub.claimPendingReviewPost(t.id, { maxAttempts: limits.reviewFailedRuns ?? limits.failedRuns });
        if (!claimed) continue;
        try {
          const proj = await hub.getProject(t.project);
          const allowedRepos = pktCfg.allowedRepos || projectRepos(proj?.github?.repo ? String(proj.github.repo).toLowerCase() : null, folders[t.project]);
          if (runCfg.checkPrBeforeStart && allowedRepos.length) {
            const check = await inspectReviewPrs({
              gh: github || (github = new GitHub()),
              task: claimed.task,
              allowedRepos,
              work: claimed.pendingReviewPost.work || 'dev',
              expectedSha: claimed.pendingReviewPost.sha,
            });
            if (check.outcome === 'drop' || check.outcome === 'already-reviewed') {
              await hub.dropQueuedReview(t.id, null, check);
              reaped.push(t.id);
              reasons.set(t.id, check.reason);
              notes.push(`${t.id}: ${check.reason}.`);
              continue;
            }
            if (check.outcome === 'requeue') {
              await hub.requeueReviewForCommit(t.id, null, check);
              reaped.push(t.id);
              tried.add(t.id);
              reasons.set(t.id, check.reason);
              notes.push(`${t.id}: ${check.reason}.`);
              continue;
            }
          }
          const postedPrs = await postPendingReviewToPrs(github || (github = new GitHub()), t.id, claimed.pendingReviewPost);
          await hub.completePendingReview({ taskId: t.id, prs: postedPrs, config: sharedInit });
          reaped.push(t.id);
          notes.push(`Posted ${claimed.pendingReviewPost.by}'s review of ${t.id} to GitHub and marked it done.`);
        } catch (e) {
          const failed = await hub.failPendingReviewPost({ taskId: t.id, error: e.message, prs: e.prs, config: sharedInit });
          reaped.push(t.id);
          notes.push(`Couldn't post ${claimed.pendingReviewPost.by}'s review of ${t.id} to GitHub: ${e.message}${failed?.stopped ? '; the task reached its retry limit and is parked' : ''}.`);
        }
      }
    }

    const maxJobs = Number(settings.maxJobs) || DEFAULT_MAX_JOBS;
    const devRunner = settings.devRunner || DEFAULT_DEV_RUNNER;
    const [out, order, allowanceOut] = await Promise.all([hub.outAgents(now), hub.agentOrder(), hub.allowancesOut ? hub.allowancesOut(now) : new Map()]);
    const routing = settings.routing && typeof settings.routing === 'object' ? settings.routing : null;
    const canRunFn = canRun || (() => true);
    let usage;
    const waiting = new Map();
    const guardSkipped = new Map();
    // GH-52: what this pass learns about AIs and folders this computer can't reach.
    const waitingOn = new Map();
    const startFailures = new Map();
    const startedAgents = new Set();
    let lastRound = null;
    if (only) allowTask = only;
    const startLimit = only ? 1 : maxJobs;
    for (let round = 0; round < maxJobs + 3 && started.length < startLimit; round++) {
      if (!unlock) {
        unlock = await dispatchLock(hub, computer, Date.now() + 1500);
        if (!unlock) {
          notes.push('Another dispatch is in progress on this computer.');
          break;
        }
      }
      settings = read();
      const verified = new Map();
      const resolve = (agent) => {
        if (!verified.has(agent)) verified.set(agent, verifyRunner(agent, { env, config: settings }));
        return verified.get(agent);
      };
      const guard = (agent) => canRun && !canRun(agent)
        ? runnerConfigBlock(agent, { env, config: shared })
        : localRunnerBlock(agent, { env, config: shared, verify: resolve });
      const checked = new Map();
      const baseCheck = runSignIn ? createSignInCheck(runSignIn, { env }) : localSignInCheck(env, settings, verifyRunner);
      const check = (agent) => baseCheck(agent, resolve(agent));
      const folders = settings.projectFolders || {};
      const capSettings = parallelCapSettings(settings);
      // The first round reuses the read above unless reaping changed tasks since. Later rounds follow
      // this call's own writes, so they read the database itself, never a live view that may lag.
      const tasks = round === 0 && !reaped.length ? initialTasks : await hub.openTasks(undefined, { fresh: true });
      const scan = occupancy(tasks, settings);
      if (round === 0) {
        notes.push(...capSettings.errors, ...scan.problems.map((problem) => `Job count: ${problem}.`));
      }
      const running = scan.jobs;
      const reviewers = {};
      const loops = new Set();
      const repos = {};
      for (const p of new Set(tasks.map((t) => t.project))) {
        const pr = await hub.getProject(p);
        reviewers[p] = pr?.reviewers || {};
        if (pr?.loop) loops.add(p);
        if (pr?.github?.repo) repos[p] = String(pr.github.repo).toLowerCase();
      }
      const packet = reviewPacketSettings(settings);
      const packetWait = reviewPacketWait(packet, now);
      // A task started in this call is never started again in it, even if its job ended at once
      // (that's a failed run for the next dispatch to count, not a reason to try again now).
      const done = new Set([...started.map((j) => j.task), ...tried]);
      const candidates = (only ? tasks.filter((t) => t.id === only) : project ? tasks.filter((t) => t.project === project) : tasks).filter((t) => !done.has(t.id));
      const reviewBreakers = await hub.reviewBreakers?.();
      const route = safeRouteSettings(settings);
      const review = safeReviewSettings(settings);
      const shared = hub.configWithShared ? await hub.configWithShared(settings) : settings;
      limits = reviewLimits(shared);
      const roles = rolesSettings(shared);
      const models = modelsSettings(shared);
      const missingFolder = (p) => folderMissing(folders[p]);
      const context = { now, roles, models, out, order, reviewers, loops, allowTask, canRun: canRunFn, running, maxJobs: Number(settings.maxJobs) || DEFAULT_MAX_JOBS, activeTasks: scan.activeTasks, allBusy: scan.allBusy, caps: capSettings.caps, reasons, devRunner, folders, missingFolder, live, stale: (t) => hub.isStale(t, now), routing, route, review, limits, reviewBreakers, packetWait, kinds: agentKindsSettings(settings).kinds };
      // An available slot can still need usage data when the assigned runner is busy.
      // GH-351: two AIs sharing a role are ranked by usage left, so that needs usage data too.
      if ((usesUsage(routing) || rolesNeedUsage(roles.primary) || usesAllowances(shared)) && !usage && running.length < maxJobs && candidates.some((task) => !skipReason(task, context))) {
        try {
          const rows = await readUsage({ now, clock: () => hub.now(), config: settings, env });
          usage = routingUsage(rows, hub.now(), settings);
        } catch (e) {
          usage = new Map();
          notes.push(`Couldn't read usage for routing: ${e.message}`);
        }
      }
      // An AI with separate allowances (Antigravity) is routed by the one its next job uses.
      const allowances = applyAllowances({ usage, out, routing, config: shared, allowanceOut, now: hub.now() });
      const roundContext = { ...context, usage: allowances.usage, out: allowances.out, second: allowances.second };
      lastRound = { candidates, context: roundContext, settings, shared, check, checked, guard };
      const job = await selectJob(candidates, { ...roundContext, waiting, guardSkipped, waitingOn },
        { guard, checked, env, config: shared, check });
      if (!job || read().paused) break;
      const { task, agent, kind, reason } = job;
      tried.add(task.id);
      const selected = resolve(agent);
      const current = verifyRunner(agent, { env, config: settings });
      if (!current.ok || current.identity !== selected.identity) {
        notes.push(`Didn't start ${agent} on ${task.id}: runner changed before launch`);
        continue;
      }
      const reservedAt = new Date();
      const runId = newRunId(reservedAt);
      const folder = canonicalFolder(folders[task.project]);
      const files = jobFiles(task, agent, kind, runId);
      const reservation = writeReservation({
        runId, agent, kind, computer, task: task.id, project: task.project, folder, githubMode,
        reservedAt, fake: Boolean(spawnFn), trackExit: Boolean(spawnFn && alive !== pidAlive), promptFile: files.file, log: files.log,
      });
      let leased;
      try {
        const onModel = allowances.second.get(agent);
        leased = await hub.takeRun(task.id, { id: runId, agent, kind, computer, githubMode, limits,
          ...(onModel && { model: onModel.model, vendor: onModel.vendor, allowance: onModel.allowance }),
          expect: { status: task.status, phase: phaseOf(task), review: Boolean(task.review) } }, liveOpts);
      } catch (error) {
        // The database may have committed despite a lost response. Retain the
        // reservation until a later dispatch can reconcile an unresolved lease.
        const current = await hub.getTask?.(task.id);
        if (current?.run?.id !== runId) throw error;
        leased = current;
      }
      if (!leased) removeReservation(agent, runId);
      if (!leased || !spawnFn) {
        await unlock();
        unlock = null;
      }
      if (!leased) continue;
      const failBeforeSpawn = async (why, breaker = true) => {
        unlock ||= await dispatchLock(hub, computer, Date.now() + 1500);
        if (!unlock) return;
        await hub.runFailed(task.id, leased.run, why, undefined, limits, { breaker, preSpawn: true });
        removeReservation(agent, runId);
        await unlock();
        unlock = null;
      };
      // A review of a task with a GitHub pull request checks the PR state first (GH-355) and gets a
      // read-only copy of it (AH-0190). Merged/closed PRs drop the review; new commits re-queue it.
      let jobPacket = null;
      if (kind === 'review' && prLinks(leased).length) {
        const allowedRepos = packet.allowedRepos || projectRepos(repos[task.project], folders[task.project]);
        const runCfg = reviewRunSettings(shared);
        let prefetched = null;
        if (runCfg.checkPrBeforeStart && githubMode !== 'off') {
          let check;
          try {
            check = await inspectReviewPrs({
              gh: github || (github = new GitHub()),
              task: leased,
              allowedRepos,
              work: reviewWork(leased).work,
            });
          } catch (e) {
            const msg = e.message?.startsWith(PACKET_FAILURE) ? e.message : `${PACKET_FAILURE}: ${e.message}`;
            await failBeforeSpawn(msg, false);
            notes.push(`Didn't start ${agent}'s review of ${task.id}: ${msg}`);
            continue;
          }
          if (check.outcome === 'drop' || check.outcome === 'already-reviewed') {
            unlock ||= await dispatchLock(hub, computer, Date.now() + 1500);
            if (unlock) {
              await hub.dropQueuedReview(task.id, leased.run, check);
              removeReservation(agent, runId);
              await unlock();
              unlock = null;
            }
            reasons.set(task.id, check.reason);
            notes.push(`Didn't start ${agent}'s review of ${task.id}: ${check.reason}.`);
            continue;
          }
          if (check.outcome === 'requeue') {
            unlock ||= await dispatchLock(hub, computer, Date.now() + 1500);
            if (unlock) {
              await hub.requeueReviewForCommit(task.id, leased.run, check);
              removeReservation(agent, runId);
              await unlock();
              unlock = null;
            }
            reasons.set(task.id, check.reason);
            notes.push(`Didn't start ${agent}'s review of ${task.id}: ${check.reason}.`);
            continue;
          }
          if (check.outcome === 'ok') {
            prefetched = check.prefetched;
            if (!leased.reviewQueue?.prs?.length && check.prs.length) {
              await hub.pinReviewQueue(task.id, check.prs);
              leased = { ...leased, reviewQueue: { prs: check.prs, at: now } };
            }
          }
        }
        if (!packet.enabled) {
          jobPacket = { disabled: true };
        } else {
          try {
            const built = await buildReviewPacket({
              task: leased, agent, stamp: runId, runsDir: packetRunsDir(settings), shared: Boolean(runAsSetting(settings)),
              gh: github || (github = new GitHub()), settings: packet, allowedRepos, prefetched,
            });
            jobPacket = { dir: built.dir, prs: built.prs };
          } catch (e) {
            if (e.headMoved && runCfg.checkPrBeforeStart) {
              const moved = e.headMoved;
              const reasonText = `review re-queued for new commit ${moved.toSha.slice(0, 7)} on ${moved.repo}#${moved.number} (was queued for ${moved.fromSha.slice(0, 7)})`;
              unlock ||= await dispatchLock(hub, computer, Date.now() + 1500);
              if (unlock) {
                await hub.requeueReviewForCommit(task.id, leased.run, {
                  prs: [{ url: moved.url, repo: moved.repo, number: moved.number, sha: moved.toSha }],
                  changed: { pr: moved.url, repo: moved.repo, number: moved.number, fromSha: moved.fromSha, toSha: moved.toSha },
                  reason: reasonText,
                });
                removeReservation(agent, runId);
                await unlock();
                unlock = null;
              }
              reasons.set(task.id, reasonText);
              notes.push(`Didn't start ${agent}'s review of ${task.id}: ${reasonText}.`);
              continue;
            }
            await failBeforeSpawn(e.message, false);
            notes.push(`Didn't start ${agent}'s review of ${task.id}: ${e.message}`);
            continue;
          }
        }
      }
      try {
        // GH-350: the prompt quotes the step's done check from the shared workflows.steps setting.
        const jobConfig = hub.configWithShared ? await hub.configWithShared(settings) : settings;
        const args = { agent, task: leased, dir: folder, kind, now, env, config: jobConfig, packet: jobPacket, runId, selected };
        let launch;
        if (spawnFn) {
          const r = startJob({ ...args, spawnFn, verify: verifyRunner });
          if (!r.pid) throw new Error('no process id');
          updateReservation(agent, runId, { state: 'running', runner: { pid: r.pid }, log: r.log });
          if (jobSettings(settings).countProcesses && jobs) jobs.record?.({ agent, task: task.id, project: task.project, kind, pid: r.pid, startedAt: now, log: r.log });
          const recorded = await hub.runStarted(task.id, { pid: r.pid, log: r.log, packet: jobPacket }, leased.run);
          if (jobPacket?.prs && recorded === false) throw new Error('its run lease changed before the PR copy was recorded');
          launch = { status: 'started', log: r.log };
        } else {
          launch = await launchSupervisor(reservation, { ...args, limits });
        }
        if (launch.status === 'unknown') {
          const currentTasks = await hub.openTasks(undefined, { fresh: true });
          const refreshed = snapshot(currentTasks, read(), { computer, live, jobs, alive, spawnFn });
          const current = refreshed.jobs.find((entry) => entry.runId === runId);
          const run = currentTasks.find((row) => row.id === task.id)?.run;
          if (current?.state === 'running' || (run?.id === runId && run.pid)) {
            launch = { status: 'started', log: files.log };
          } else {
            reasons.set(task.id, launch.reason);
            notes.push(`Couldn't confirm the start of ${agent} on ${task.id}: ${launch.reason}.`);
            continue;
          }
        }
        if (launch.status === 'failed') throw new Error(launch.reason);
        started.push({ task: task.id, agent, kind, reason, log: launch.log });
        startedAgents.add(agent);
      } catch (e) {
        if (!unlock) unlock = await dispatchLock(hub, computer, Date.now() + 1500);
        if (unlock) {
          const current = occupancy(await hub.openTasks(undefined, { fresh: true }), read()).jobs.find((entry) => entry.runId === runId);
          if (!current || current.state === 'reserved') {
            await hub.runFailed(task.id, leased.run, `couldn't start: ${e.message}`, undefined, limits, { preSpawn: true });
            removeReservation(agent, runId);
          }
        }
        if (maintenance) result.failed = true;
        if (!/lease/i.test(e.message)) startFailures.set(agent, e.message);
        reasons.set(task.id, `couldn't start ${agent}: ${e.message}`);
        notes.push(`Couldn't start ${agent} on ${task.id}: ${e.message}`);
      }
      if (unlock) {
        await unlock();
        unlock = null;
      }
    }
    // GH-52: the background pass (hub tick, hub daemon) records what this computer can't reach, so
    // hub status and the user see it. Only a full pass knows enough to clear an outage, and only the
    // hub's own pass records them: a command run inside an AI's sandbox can fail a sign-in check that works.
    if (maintenance && !only && !project && lastRound && canRecordOutages(hub)) {
      try {
        notes.push(...await recordOutagesAfterPass(hub, {
          computer, env, canRun: canRunFn, out, startFailures, startedAgents, waitingOn, lastRound, tried,
        }));
      } catch (e) {
        notes.push(`Couldn't record what this computer can't reach: ${e.message}`);
      }
    }
    for (const [id, why] of waiting) {
      if (!tried.has(id) && !reasons.has(id)) reasons.set(id, why);
      if (!tried.has(id)) notes.push(`${id} is waiting on usage: ${why}`);
    }
    for (const [id, why] of guardSkipped) {
      if (!tried.has(id) && !reasons.has(id)) reasons.set(id, why);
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

/** GH-52: the outages a full background pass found (see recordDispatchOutages). */
async function recordOutagesAfterPass(hub, { computer, env, canRun, out, startFailures, startedAgents, waitingOn, lastRound, tried }) {
  const { candidates, context, settings, shared, check, checked, guard } = lastRound;
  const runner = (agent) => Object.hasOwn(RUNNERS, agent) && canRun(agent) && !guard(agent);
  const jobKind = (t) => (t.review || phaseOf(t) === 'review' ? 'review' : t.returnedTo ? 'rework' : 'work');
  const missing = new Map();
  for (const t of candidates) {
    if (!context.missingFolder(t.project) || !skipReason(t, context)?.startsWith('the folder of project')) continue;
    const entry = missing.get(t.project) || { dir: context.folders[t.project], tasks: [] };
    entry.tasks.push(t);
    missing.set(t.project, entry);
  }
  // Work that wanted an AI and got none: not skipped for another reason, not waiting on capacity.
  const waiting = candidates.filter((t) => !tried.has(t.id) && !context.reasons.has(t.id)).map((t) => ({ task: t, kind: jobKind(t) }));
  const grokModel = (agent) => agent === 'grok' && /model/i.test(String(checked.get(agent) || ''));
  return recordDispatchOutages(hub, {
    computer, checked, startFailures, startedAgents, missing, waiting, out, tasks: candidates,
    waitingOn: new Map([...waitingOn].filter(([id]) => !tried.has(id))), // a task that started isn't waiting
    recheck: async (agent) => (runner(agent) ? runnerGuardBlock(agent, { env, config: shared, check }) : undefined),
    runners: RUNNER_ORDER.filter(runner),
    usageBlocked: (agent) => usageBlock(agent, context.routing, context.usage),
    fixFor: (agent) => (grokModel(agent) ? 'choose a Grok model your plan includes:  hub model set grok <model>' : signInFix(agent, settings)),
  });
}

function reviewPacketWait(packet, now) {
  return (task) => {
    const failure = task.runFailures;
    if (!failure?.why?.startsWith(PACKET_FAILURE)) return null;
    const at = toDate(failure.at);
    const minutes = at ? packet.retryMinutes - (now.getTime() - at.getTime()) / 60_000 : 0;
    return minutes > 0 ? `its pull request couldn't be read; trying again in ${Math.ceil(minutes)} min (${failure.why})` : null;
  };
}

/** True when an AI's jobs may move to a second allowance (models.perAi.<ai>.whenOut), which needs its usage read. */
function usesAllowances(config) {
  return Object.keys(ALLOWANCES).some((agent) => whenOutModel(agent, config));
}

/**
 * The allowance a job that hit its usage limit used, when only that allowance is to be held: the AI
 * has a second allowance to use (models.perAi.<ai>.whenOut), or the job ran on one (run.allowance).
 * Else null: the whole AI is out, as before.
 */
async function pausedAllowance(hub, run, config) {
  const list = ALLOWANCES[run.agent];
  if (!list) return null;
  const shared = hub.configWithShared ? await hub.configWithShared(config) : config;
  if (!run.allowance && !whenOutModel(run.agent, shared)) return null;
  return list.find((a) => a.id === run.allowance) || allowanceOf(run.agent, run.model || null);
}

function snapshot(tasks, config, { computer, live, jobs, alive, spawnFn, prune = false }) {
  const settings = jobSettings(config);
  const fakeAlive = alive === pidAlive && spawnFn ? (pid) => tasks.some((task) => task.run?.pid === pid) : alive;
  return jobSnapshot({
    tasks, settings, folders: config.projectFolders, computer, liveLease: live, fakeAlive, prune,
    scan: jobs?.scan(settings),
    ...(spawnFn && { settings: { countProcesses: false, countUnregistered: false } }),
  });
}

/** Why each open task isn't being started (for hub run). */
export async function explainQueue(hub, { project = null, allowTask = null, now = hub.now(), computer = os.hostname(),
  config = readConfig() || {}, alive = pidAlive, env = process.env, canRun, runSignIn,
  readUsage = readAllUsage, jobs, eligibleOnly = false, verify = resolveLocalRunner,
} = {}) {
  const folders = config.projectFolders || {};
  const sharedConfig = hub.configWithShared ? await hub.configWithShared(config) : config;
  const [out, order, tasks, reviewBreakers, allowanceOut] = await Promise.all([
    hub.outAgents(now), hub.agentOrder(), hub.openTasks(), hub.reviewBreakers?.(), hub.allowancesOut ? hub.allowancesOut(now) : new Map(),
  ]);
  const live = (run) => isLive(run, { now: now.getTime(), staleMs: hub.staleMs, computer, alive });
  const scan = snapshot(tasks, config, { computer, live, jobs, alive });
  const reaping = new Set();
  const prospective = (task) => {
    if (!eligibleOnly || !task.run || live(task.run) || scan.activeTasks.has(task.id) || task.run.computer && task.run.computer !== computer) return task;
    reaping.add(task.id);
    // A usage-limit exit is reaped as a pause (runPaused), which doesn't count as a failed run.
    const limited = task.run.pid && !alive(task.run.pid) && detectUsageLimit(readLogTail(task.run.log), now);
    const kind = task.run.kind || 'work';
    const count = (task.runFailures?.count || 0) + (limited ? 0 : 1);
    const runFailures = { count, lastAgent: task.run.agent, kind };
    const reviewRetry = !limited && kind === 'review' ? { agent: task.run.agent, count } : task.reviewRetry;
    const released = task.status === 'claimed' && task.claimedBy === task.run.agent ? { status: 'todo', claimedBy: null } : {};
    if (task.pendingReviewPost) {
      return { ...task, ...released, run: null, pendingReviewPost: { ...task.pendingReviewPost, postingAt: null } };
    }
    return { ...task, ...released, run: null, runFailures, ...(reviewRetry ? { reviewRetry } : {}) };
  };
  const loops = new Set();
  const reviewers = {};
  const candidates = tasks.filter((t) => !project || t.project === project).map(prospective);
  for (const p of new Set(candidates.map((t) => t.project))) {
    const pr = await hub.getProject(p);
    if (pr?.loop) loops.add(p);
    reviewers[p] = pr?.reviewers || {};
  }
  const context = {
    now,
    roles: rolesSettings(sharedConfig),
    models: modelsSettings(sharedConfig),
    folders, missingFolder: (p) => folderMissing(folders[p]), loops, allowTask, out, live, stale: (t) => hub.isStale(t, now), reviewers, order, running: scan.jobs, allBusy: scan.allBusy, activeTasks: scan.activeTasks,
    caps: parallelCapSettings(config).caps, reaping,
    canRun: canRun || (() => true),
    devRunner: config.devRunner || DEFAULT_DEV_RUNNER,
    maxJobs: Number(config.maxJobs) || DEFAULT_MAX_JOBS,
    routing: config.routing, route: safeRouteSettings(config), review: safeReviewSettings(config), limits: reviewLimits(sharedConfig), reviewBreakers,
    kinds: agentKindsSettings(config).kinds,
    packetWait: reviewPacketWait(reviewPacketSettings(config), now),
  };
  const local = !detectCiOrCloud(env).length;
  if (local && (usesUsage(context.routing) || rolesNeedUsage(context.roles.primary) || usesAllowances(sharedConfig)) && candidates.some((t) => !skipReason(t, context))) {
    try {
      const rows = await readUsage({ now, clock: () => hub.now(), config, env });
      context.usage = routingUsage(rows, hub.now(), config);
    } catch {
      // Dispatch reports usage read failures. Queue explanations still work without quota data.
    }
  }
  const verified = new Map();
  const resolve = (agent) => {
    if (!verified.has(agent)) verified.set(agent, verify(agent, { env, config: sharedConfig }));
    return verified.get(agent);
  };
  const guard = (agent) => canRun && runSignIn
    ? runnerConfigBlock(agent, { env, config: sharedConfig }) : localRunnerBlock(agent, { env, config: sharedConfig, verify: resolve });
  const allowances = applyAllowances({ usage: context.usage, out, routing: context.routing, config: sharedConfig, allowanceOut, now: hub.now() });
  Object.assign(context, { usage: allowances.usage, out: allowances.out, second: allowances.second });
  const checked = new Map();
  const baseCheck = runSignIn ? createSignInCheck(runSignIn, { env }) : localSignInCheck(env, config, verify);
  const check = (agent) => runSignIn ? baseCheck(agent) : baseCheck(agent, resolve(agent));
  if (eligibleOnly && (!local || config.paused || env.HUB_NO_DISPATCH === '1')) return [];
  const canRetryPendingPost = !['off', 'defer'].includes(restrictedGitHubMode(env.HUB_GITHUB));
  const queue = [];
  for (const t of candidates) {
    let why = skipReason(t, context);
    let job;
    if (!why && local) {
      const guardSkipped = new Map();
      const reviewSkipped = new Map();
      const reasons = new Map();
      job = await selectJob([t], { ...context, guardSkipped, reviewSkipped, reasons }, { guard, checked, env, config: sharedConfig, check });
      if (!job) why = reasons.get(t.id) || [reviewSkipped.get(t.id), guardSkipped.get(t.id)].filter(Boolean).join('; ') || null;
    }
    const pendingPostEligible = Boolean(
      eligibleOnly && canRetryPendingPost && t.pendingReviewPost && !scan.activeTasks.has(t.id) && !live(t.run)
      && !isReviewPostingLive(t.pendingReviewPost, now)
      && (t.pendingReviewPost.attempts || 0) < (context.limits.reviewFailedRuns ?? context.limits.failedRuns)
    );
    if (!eligibleOnly || job || pendingPostEligible) queue.push({ id: t.id, title: t.title, why });
  }
  return queue;
}
