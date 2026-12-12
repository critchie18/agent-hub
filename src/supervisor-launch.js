import { fork } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hubDir } from './config.js';
import { runnerEnv } from './delegate.js';
import { launchFile } from './jobs.js';
import { pidAlive, START_GRACE_MS } from './runs.js';

export async function dispatchLock(hub, computer, deadline) {
  let backoff = 25;
  while (Date.now() < deadline) {
    const unlock = await hub.takeDispatchLock(computer, pidAlive);
    if (unlock) return unlock;
    await delay(Math.min(backoff, Math.max(0, deadline - Date.now())));
    backoff = Math.min(backoff * 2, 250);
  }
  return null;
}

// Keep installation hints for revalidation here. startJob filters the vendor environment again.
export function supervisorEnv(agent, env, runId) {
  const childEnv = { ...runnerEnv(agent, env, runId), HUB_HOME: hubDir() };
  if (process.platform !== 'win32' && agent === 'codex' && env.NVM_DIR) childEnv.NVM_DIR = env.NVM_DIR;
  if (process.platform === 'win32' && agent === 'codex') {
    const key = Object.keys(env).find((name) => name.toUpperCase() === 'NPM_CONFIG_PREFIX');
    if (key) childEnv.NPM_CONFIG_PREFIX = env[key];
  }
  for (const key of ['FIRESTORE_EMULATOR_HOST', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'HUB_CREDENTIALS', 'HUB_PROJECT_ID']) {
    if (env[key]) childEnv[key] = env[key];
  }
  return childEnv;
}

/** The parent only waits for startup. The supervisor owns the child and its slot thereafter. */
export async function launchSupervisor(reservation, { env, config, packet, limits, selected }) {
  const { agent, runId, reservedAt } = reservation;
  const file = launchFile(agent, runId);
  fs.writeFileSync(file, JSON.stringify({ config, packet, limits, selected }), { flag: 'wx', mode: 0o600 });
  const childEnv = supervisorEnv(agent, env, runId);
  return new Promise((resolve) => {
    let child;
    try {
      child = fork(fileURLToPath(new URL('./supervisor.js', import.meta.url)), [], {
        env: childEnv, execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
      });
    } catch (error) {
      fs.rmSync(file, { force: true });
      resolve({ status: 'failed', reason: error.message });
      return;
    }
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('message', finish);
      if (child.connected) child.disconnect();
      child.unref();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: 'unknown', reason: 'the supervisor did not acknowledge the launch' }),
      Math.max(1, Date.parse(reservedAt) + START_GRACE_MS - Date.now()));
    child.once('message', finish);
    child.once('error', (error) => {
      fs.rmSync(file, { force: true });
      finish({ status: 'failed', reason: error.message });
    });
    child.once('exit', () => finish({ status: 'unknown', reason: 'the supervisor exited before acknowledging the launch' }));
  });
}
