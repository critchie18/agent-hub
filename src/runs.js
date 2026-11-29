import os from 'node:os';

/**
 * Run leases (AH-0013): when the hub starts an AI on a task, the task gets
 * run: { agent, kind, computer, pid, log, startedAt }, so no second job is started for it.
 * One definition of "live", used by the store (pickNext, claim) and by dispatch.
 */

/** A lease with no process yet (it's being started) is live this long. */
export const START_GRACE_MS = 60e3;

const ms = (v) => (v?.toDate ? v.toDate().getTime() : v instanceof Date ? v.getTime() : v ? new Date(v).getTime() : NaN);

/** Is this process running on this computer? */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // it exists, it just isn't ours
  }
}

/**
 * Is the lease live? It's younger than the stale time and, on this computer, its process is
 * running (or it has none yet and is within the start grace). A lease from another computer is
 * trusted until the stale time is up.
 */
export function isLive(run, { now = Date.now(), staleMs = 6 * 3600e3, computer = os.hostname(), alive = pidAlive } = {}) {
  if (!run || !run.agent) return false;
  const started = ms(run.startedAt);
  if (!Number.isFinite(started) || now - started > staleMs) return false;
  if (run.computer && run.computer !== computer) return true;
  if (run.pid === null || run.pid === undefined) return now - started < START_GRACE_MS;
  return alive(run.pid);
}
