import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { getDb } from './db.js';
import { Hub } from './store.js';
import { startJob } from './delegate.js';
import { dispatch, explainQueue } from './dispatch.js';
import { dispatchLock } from './supervisor-launch.js';
import { launchFile, liveJobs, processIdentity, readReservation, removeReservation, updateReservation } from './jobs.js';
import { START_GRACE_MS } from './runs.js';

const agent = process.env.HUB_AGENT;
const runId = process.env.HUB_RUN_ID;
let hub;
let reservation;
let lease;
let options;
let job;
let child;
let exited;
let recorded = false;

function acknowledge(result) {
  if (process.connected) process.send(result, () => {});
}

async function withLock(deadline, action) {
  const unlock = await dispatchLock(hub, reservation.computer, deadline);
  if (!unlock) return false;
  try {
    if (!readReservation(agent, runId)) return false;
    await action();
    return true;
  } finally {
    await unlock();
  }
}

async function publish() {
  const { pid, log } = job;
  const entry = updateReservation(agent, runId, { state: 'running', log });
  const attached = await hub.runStarted(reservation.task, { pid, log, procStart: entry?.runner?.procStart, packet: options.packet }, lease);
  recorded = true;
  if (options.packet?.prs && !attached) {
    try { process.kill(process.platform === 'win32' ? pid : -pid); } catch { /* already exited */ }
    return 'its run lease changed before the PR copy was recorded';
  }
  return null;
}

async function supervise() {
  reservation = readReservation(agent, runId);
  if (!reservation) throw new Error('the run reservation no longer exists');
  const file = launchFile(agent, runId);
  options = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.rmSync(file, { force: true });
  hub = new Hub(getDb(), { staleHours: Number(process.env.HUB_STALE_HOURS) || undefined });
  const deadline = Date.parse(reservation.reservedAt) + START_GRACE_MS;
  let spawned;
  const authorized = await withLock(deadline, async () => {
    const current = readReservation(agent, runId);
    const task = await hub.getTask(current.task);
    if (Date.now() >= deadline || current.state !== 'reserved' || task.run?.id !== runId) {
      throw new Error('the run reservation or lease changed before launch');
    }
    lease = task.run;
    updateReservation(agent, runId, { state: 'launching', supervisor: processIdentity(process.pid) });
    job = startJob({
      agent, task, dir: current.folder, kind: current.kind, runId, config: options.config, packet: options.packet, selected: options.selected,
      watch(handle) {
        child = handle;
        exited = new Promise((resolve) => {
          handle.once('exit', resolve);
          handle.once('error', resolve);
        });
        spawned = new Promise((resolve) => {
          handle.once('spawn', () => resolve(null));
          handle.once('error', resolve);
        });
      },
    });
    if (job.pid) updateReservation(agent, runId, { runner: processIdentity(job.pid) });
  });
  if (!authorized) throw new Error('the supervisor could not verify the reservation before its deadline');
  const error = await spawned;
  if (error) throw error;
  let publicationFailure;
  const published = await withLock(deadline, async () => {
    publicationFailure = await publish();
  });
  if (publicationFailure) acknowledge({ status: 'failed', reason: publicationFailure });
  else if (published) acknowledge({ status: 'started', log: job.log });
  else acknowledge({ status: 'unknown', reason: 'the runner started but its publication could not be confirmed' });
}

async function retire() {
  // Take an OS snapshot while the wrapper is alive as well as after it exits. It retains
  // verified members that outlive a wrapper, including Windows launchers without POSIX groups.
  let ended = false;
  exited.then(() => { ended = true; });
  const scanOptions = {
    settings: { countProcesses: false, countUnregistered: false },
    onlyRunId: runId,
  };
  for (;;) {
    const entry = readReservation(agent, runId);
    if (!entry && ended) break;
    const observed = liveJobs({ ...scanOptions, prune: false });
    const known = new Set([entry?.runner?.pid, entry?.supervisor?.pid, ...(entry?.descendants || []).map((member) => member.pid)]);
    const newMembers = observed.jobs.some((row) => row.trackedPids?.some((pid) => !known.has(pid)));
    if (ended || !recorded || newMembers) {
      let occupied = true;
      const checked = await withLock(Date.now() + 1500, async () => {
        if (!recorded) await publish();
        const scan = liveJobs({ ...scanOptions, prune: true });
        occupied = Boolean(scan.allBusy || scan.jobs.length);
      });
      if (ended && (checked && !occupied || !readReservation(agent, runId))) break;
    }
    if (ended) await delay(250);
    else await Promise.race([exited, delay(1500, undefined, { ref: false })]);
  }
  const env = { ...process.env };
  delete env.HUB_RUN_ID;
  delete env.HUB_AGENT;
  delete env.HUB_PROJECT;
  delete env.HUB_TASK;
  if ((await explainQueue(hub, { env, computer: reservation.computer, eligibleOnly: true })).length) {
    await dispatch(hub, { env, computer: reservation.computer });
  }
}

try {
  await supervise();
} catch (error) {
  if (child?.pid) {
    acknowledge({ status: 'unknown', reason: error.message });
  } else {
    acknowledge({ status: 'failed', reason: error.message });
    if (hub && reservation) {
      await withLock(Date.now() + 1500, async () => {
        const current = readReservation(agent, runId);
        if (current.state === 'running' || current.runner?.pid) return;
        const expected = lease || { id: runId };
        await hub.runFailed(reservation.task, expected, `couldn't start: ${error.message}`, undefined, options?.limits, { preSpawn: true });
        removeReservation(agent, runId);
      });
    }
  }
} finally {
  try {
    if (child?.pid) await retire();
  } catch (error) {
    if (job?.log) fs.appendFileSync(job.log, `\nHub supervisor: ${error.message}\n`);
  } finally {
    if (hub) await hub.db.terminate();
    if (process.connected) process.disconnect();
  }
}
