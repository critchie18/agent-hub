import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { hubDir, readConfig } from './config.js';
import { dispatch } from './dispatch.js';
import { HubError } from './errors.js';
import { pidAlive } from './runs.js';
import { syncProject } from './sync.js';
import { classifyGitHubError, notifyOutages, recordGitHubOutage } from './outages.js';
import { fileMonthlyReview } from './reports.js';

export const DEFAULT_INTERVAL = 60;
const heartbeatPath = () => path.join(hubDir(), 'heartbeat.json');
const daemonPath = () => path.join(hubDir(), 'daemon.json');
const stopPath = (token) => path.join(hubDir(), `daemon-stop-${token}`);
const logPath = () => path.join(hubDir(), 'daemon.log');

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function writeJson(file, data, { exclusive = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function readHeartbeat(now) {
  const entry = readJson(heartbeatPath());
  if (!entry) return null;
  return { ...entry, stale: now.getTime() - Date.parse(entry.at) >= 3 * entry.interval * 1000 };
}

export function formatHeartbeat(heartbeat) {
  if (!heartbeat) return 'No heartbeat yet. Run hub tick or hub daemon start.';
  const warnings = [heartbeat.stale && 'stale', !heartbeat.ok && 'last tick had errors'].filter(Boolean);
  return `Last heartbeat ${heartbeat.at}${warnings.length ? ` (warning: ${warnings.join(', ')})` : ''}.`;
}

/** One local pass, using the same sync, dispatch and lease rules as interactive commands. */
export async function tick({ getHub, getGitHub, projects = [], github = true, allowDispatch = true, env = process.env,
  now = () => new Date(), interval = DEFAULT_INTERVAL, sync = syncProject, dispatchJobs = dispatch, fileReview = fileMonthlyReview, liveViews = false, computer = os.hostname() } = {}) {
  const notes = [];
  const synced = [];
  let result = { started: [], reaped: [] };
  let ok = true;
  const outage = async (fn) => {
    try {
      await fn();
    } catch (e) {
      notes.push(`Couldn't record what this computer can't reach: ${e.message}`);
    }
  };
  try {
    const hub = getHub();
    // The daemon keeps live views of open tasks, projects and agents between passes, so an idle
    // pass costs a few database reads instead of one per open task (see Hub.startLiveViews).
    // If the views aren't ready, this pass reads the database directly, as a one-off hub tick does.
    if (liveViews && hub.startLiveViews) {
      try {
        await hub.startLiveViews();
      } catch (e) {
        notes.push(`Couldn't start the live views; reading the database directly: ${e.message}`);
      }
    }
    if (github) {
      const config = readConfig();
      const localProjects = Object.keys(config?.projectFolders || {});
      for (const project of new Set([...localProjects, ...projects])) {
        try {
          if (!(await hub.getProject(project))?.github?.repo) continue;
          const summary = await sync(hub, getGitHub(), project, { autoApprove: config?.github?.trustedAssociations });
          synced.push(project);
          for (const warning of summary.warnings) notes.push(`GitHub (${project}): ${warning}`);
          if (summary.warnings.length) ok = false;
          // A sync that read GitHub can still fail to write to it (pushes, PR reviews): those failures
          // are warnings, and one that says GitHub is out of reach keeps the outage open.
          const unreachable = summary.warnings.find((warning) => classifyGitHubError(warning));
          await outage(() => recordGitHubOutage(hub, { project, computer, error: unreachable ? new Error(unreachable) : null }));
        } catch (e) {
          ok = false;
          notes.push(`GitHub (${project}): ${e.message}`);
          // GH-52: GitHub that can't be read is shown (hub status) and, if it lasts, sent to the user once.
          await outage(() => recordGitHubOutage(hub, { project, computer, error: e }));
        }
      }
    }
    // GH-353: last month's workflow review, filed once for every computer when reports.monthlyReview is on.
    try {
      const filed = await fileReview(hub, { now: now(), config: hub.configWithShared ? await hub.configWithShared() : readConfig() });
      if (filed?.task) notes.push(`Filed ${filed.task}, the monthly workflow review for ${filed.month}.`);
      if (filed?.note) notes.push(filed.note);
    } catch (e) {
      ok = false;
      notes.push(`Monthly workflow review: ${e.message}`);
    }
    const dispatchEnv = allowDispatch ? env : { ...env, HUB_NO_DISPATCH: '1' };
    const { notes: dispatchNotes, ...jobs } = await dispatchJobs(hub, { now: now(), env: dispatchEnv, maintenance: true, computer });
    result = jobs;
    notes.push(...dispatchNotes);
    if (jobs.failed) ok = false;
    // GH-52: each outage on this computer that has lasted is sent to the user, once.
    await outage(async () => {
      for (const sent of await notifyOutages(hub, { computer, now: now() })) notes.push(`Told the user (${sent.note}): ${sent.title}`);
    });
  } catch (e) {
    ok = false;
    notes.push(e.message);
  }
  const heartbeat = { at: now().toISOString(), interval, ok };
  writeJson(heartbeatPath(), heartbeat);
  return { ...result, synced, notes, heartbeat };
}

export function readDaemon() {
  const entry = readJson(daemonPath());
  if (!entry || !pidAlive(entry.pid)) return { running: false };
  return { running: true, ...entry, stopping: fs.existsSync(stopPath(entry.token)), log: logPath() };
}

export function stopDaemon() {
  const daemon = readDaemon();
  if (!daemon.running) return daemon;
  fs.writeFileSync(stopPath(daemon.token), '', { mode: 0o600 });
  return { ...daemon, stopping: true };
}

export async function startDaemon(args) {
  const existing = readDaemon();
  if (existing.running) return existing;
  fs.mkdirSync(hubDir(), { recursive: true, mode: 0o700 });
  const log = fs.openSync(logPath(), 'a', 0o600);
  let child;
  try {
    const entry = fileURLToPath(new URL('../bin/hub.js', import.meta.url));
    child = spawn(process.execPath, [entry, 'daemon', 'run', ...args], {
      detached: true, windowsHide: true, stdio: ['ignore', log, log, 'ipc'],
    });
  } finally {
    fs.closeSync(log);
  }
  return new Promise((resolve, reject) => {
    const onExit = () => reject(new HubError(`The daemon did not start. Check ${logPath()}.`));
    child.once('error', reject);
    child.once('exit', onExit);
    child.once('message', () => {
      child.removeListener('exit', onExit);
      child.unref();
      try {
        const status = readDaemon();
        if (!status.running) onExit();
        else resolve(status);
      } catch (e) {
        reject(e);
      }
    });
  });
}

/** How long one daemon pass may run. Longer means a call that never answers (a stalled network). */
export const MAX_PASS_MS = 15 * 60_000;

/**
 * Run in the foreground for a scheduler, or in the detached child started by hub.
 * A pass that runs longer than maxPassMs is stuck (a database or GitHub call that never answers):
 * the daemon then gives up its place and exits with an error, so the service manager (systemd's
 * Restart=on-failure, as the installer sets it up) starts a fresh one. AI jobs it started keep running.
 */
export async function runDaemon(interval, pass, { maxPassMs = MAX_PASS_MS, onStuck = () => process.exit(75), log = console.error } = {}) {
  const entry = { pid: process.pid, token: randomUUID(), interval };
  let ownsState = false;
  let stuckPass = false;
  const controller = new AbortController();
  const onStop = () => controller.abort();
  const ownsEntry = () => readJson(daemonPath())?.token === entry.token;
  try {
    const old = readJson(daemonPath());
    if (!old || !pidAlive(old.pid)) {
      if (old && readJson(daemonPath())?.token === old.token) {
        fs.rmSync(daemonPath(), { force: true });
        fs.rmSync(stopPath(old.token), { force: true });
      }
      try {
        writeJson(daemonPath(), entry, { exclusive: true });
        ownsState = true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    if (process.connected) {
      process.send({ ready: ownsState }, () => {
        if (process.connected) process.disconnect();
      });
    }
    if (!ownsState) return;
    process.on('SIGINT', onStop);
    process.on('SIGTERM', onStop);
    const running = () => !controller.signal.aborted && ownsEntry() && !fs.existsSync(stopPath(entry.token));
    while (running()) {
      let timer;
      const stuck = new Promise((resolve) => { timer = setTimeout(() => resolve(STUCK), maxPassMs); });
      try {
        const outcome = await Promise.race([pass(), stuck]);
        if (outcome === STUCK) {
          stuckPass = true;
          const howLong = maxPassMs >= 60_000 ? `${Math.round(maxPassMs / 60_000)} minutes` : `${Math.round(maxPassMs / 1000)} seconds`;
          log(`A daemon pass has run for ${howLong} without finishing (a database or GitHub call that never answered). Exiting so a fresh daemon starts (the service restarts it; a daemon started by hand needs hub daemon start).`);
          break;
        }
      } catch (e) {
        log(e.message);
      } finally {
        clearTimeout(timer);
      }
      for (let second = 0; second < interval && running(); second++) {
        await sleep(1000, undefined, { signal: controller.signal });
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') throw e;
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
    if (ownsState && ownsEntry()) fs.rmSync(daemonPath(), { force: true });
    if (ownsState) fs.rmSync(stopPath(entry.token), { force: true });
  }
  // The stuck call still holds the process open (a child process or a socket), so end it here.
  if (stuckPass) onStuck();
}
const STUCK = Symbol('stuck');

export const SCHEDULER_INSTRUCTIONS = `Run the daemon under your own signed-in user account. Use absolute paths and make Node, gh and your AI CLIs available on the scheduler's PATH.

Linux (systemd user service)
  Save ~/.config/systemd/user/agent-hub.service with:
    [Service]
    ExecStart=/absolute/path/to/hub daemon run
    Restart=on-failure
    [Install]
    WantedBy=default.target
  Run: systemctl --user daemon-reload
  Run: systemctl --user enable --now agent-hub.service
  To disable: systemctl --user disable --now agent-hub.service

macOS (launchd user agent)
  Save ~/Library/LaunchAgents/local.agent-hub.plist with a Label of local.agent-hub,
  ProgramArguments of [/absolute/path/to/hub, daemon, run], and RunAtLoad set to true.
  Run: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.agent-hub.plist
  To unload: launchctl bootout gui/$(id -u)/local.agent-hub

Windows (Task Scheduler)
  Save a batch file that calls the full path to hub.cmd with arguments daemon run.
  Run: schtasks /create /tn AgentHub /sc ONLOGON /it /tr "C:\\path\\to\\agent-hub-daemon.cmd"
  Run now: schtasks /run /tn AgentHub
  To disable future starts: schtasks /change /tn AgentHub /disable

Use hub daemon status to check the daemon and hub daemon stop to finish the current pass and stop it.`;
