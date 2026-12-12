// AH-0219 & AH-0164: per-AI live job register, reservations, and process-scan backstop.
// Tracks pending (`reserved`, `launching`) and live (`running`) reservations in `<hubDir>/runs/jobs/`,
// legacy `<agent>-<pid>.json` records, local task leases, and unregistered headless vendor processes.
// When unsure, an AI counts as busy (fail closed).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hubDir } from './config.js';
import { HubError } from './errors.js';
import { START_GRACE_MS, pidAlive } from './runs.js';
import { RUNNER_ORDER } from './signin-guard.js';
import { DEFAULT_MAX_PARALLEL } from './settings.js';

export const DEFAULT_JOBS = Object.freeze({ countProcesses: true, countUnregistered: true });

/** Validates the jobs.* settings; throws a HubError naming the setting. */
export function jobSettings(config) {
  const jobs = config?.jobs;
  if (jobs !== undefined && jobs !== null && (typeof jobs !== 'object' || Array.isArray(jobs))) {
    throw new HubError('The "jobs" setting in ~/.agent-hub/config.json must be an object, e.g. { "countProcesses": true }.');
  }
  const out = {};
  for (const key of Object.keys(DEFAULT_JOBS)) {
    const v = jobs?.[key] ?? DEFAULT_JOBS[key];
    if (typeof v !== 'boolean') throw new HubError(`jobs.${key} in ~/.agent-hub/config.json must be true or false (default true), not ${JSON.stringify(v)}.`);
    out[key] = v;
  }
  return out;
}

export function jobsDir() {
  return path.join(hubDir(), 'runs', 'jobs');
}

export function newRunId(now = new Date()) {
  const stamp = Math.max(0, Math.trunc(now.getTime())).toString(36);
  return `r-${stamp}-${crypto.randomBytes(5).toString('hex')}`;
}

export function canonicalFolder(folder) {
  if (!folder) return null;
  try {
    return fs.realpathSync(String(folder));
  } catch {
    return path.resolve(String(folder));
  }
}

// ---- processes ----

/** Splits a Windows or ps command line into words (quotes respected; good enough to find a marker). */
export function splitCommandLine(line) {
  const out = [];
  for (const m of String(line || '').matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) out.push(m[1] ?? m[2]);
  return out;
}

function linuxProcesses(uid, proc = '/proc') {
  const out = [];
  for (const name of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(proc, name);
    try {
      if (uid !== null && fs.statSync(dir).uid !== uid) continue;
      const stat = fs.readFileSync(path.join(dir, 'stat'), 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // rest[0] is field 3 (state): ppid is field 4, pgrp 5, session 6, starttime 22.
      // start stays the raw tick count. Pid reuse compares it; display converts it later.
      const argv = fs.readFileSync(path.join(dir, 'cmdline'), 'utf8').split('\0').filter(Boolean);
      if (!argv.length) continue; // a kernel thread
      if (rest[0] === 'Z' || rest[0] === 'X') continue; // finished, waiting to be cleared
      out.push({ pid: Number(name), ppid: Number(rest[1]), pgid: Number(rest[2]), sid: Number(rest[3]), start: rest[19], argv });
    } catch {
      // the process ended while we read it
    }
  }
  return out;
}

function macProcesses(uid, run) {
  const text = run('ps', ['-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart=,command=']);
  const out = [];
  for (const line of text.split('\n')) {
    // lstart is five words: "Sun Dec  6 16:40:00 2026"
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/);
    if (!m || (uid !== null && Number(m[4]) !== uid) || m[5].startsWith('Z')) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), sid: null, start: m[6].replace(/\s+/g, ' '), argv: splitCommandLine(m[7]) });
  }
  return out;
}

const WIN_PS = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n="Start";e={$_.CreationDate.ToUniversalTime().ToString("o")}},CommandLine | ConvertTo-Json -Compress';

function windowsProcesses(run) {
  const rows = JSON.parse(run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS]) || '[]');
  return (Array.isArray(rows) ? rows : [rows]).filter((r) => r.CommandLine).map((r) => ({
    pid: r.ProcessId, ppid: r.ParentProcessId, pgid: null, sid: null, start: r.Start || null, argv: splitCommandLine(r.CommandLine),
  }));
}

const runText = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

/** This user's processes: [{ pid, ppid, pgid, sid, start, argv }]. Throws if the list can't be read. */
export function listProcesses({ platform = process.platform, uid = typeof process.getuid === 'function' ? process.getuid() : null, run = runText, proc } = {}) {
  if (platform === 'linux') return linuxProcesses(uid, proc);
  if (platform === 'win32') return windowsProcesses(run);
  return macProcesses(uid, run);
}

/** The process's start time as the operating system reports it, or null if it can't be read. */
export function procStartOf(pid, { platform = process.platform, run = runText, proc = '/proc' } = {}) {
  try {
    if (platform === 'linux') {
      const stat = fs.readFileSync(path.join(proc, String(pid), 'stat'), 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
    }
    if (platform === 'win32') {
      const ps = `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CreationDate.ToUniversalTime().ToString("o")`;
      return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]).trim() || null;
    }
    return run('ps', ['-o', 'lstart=', '-p', String(Number(pid))]).trim().replace(/\s+/g, ' ') || null;
  } catch {
    return null;
  }
}

export function processIdentity(pid, { procs = null, startOf = procStartOf, platform = process.platform, proc = '/proc' } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const fromList = procs?.find((p) => p.pid === pid) || null;
  if (fromList) {
    return { pid, procStart: fromList.start ?? null, pgid: fromList.pgid ?? null, sid: fromList.sid ?? null };
  }
  let pgid = null;
  let sid = null;
  if (platform === 'linux') {
    try {
      const stat = fs.readFileSync(path.join(proc, String(pid), 'stat'), 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      pgid = Number(rest[2]) || null;
      sid = Number(rest[3]) || null;
    } catch {
      // process may have ended or /proc unavailable
    }
  }
  return { pid, procStart: startOf(pid), pgid, sid };
}

// Usual Linux user-space tick (USER_HZ). Used only when `getconf CLK_TCK` can't be read.
const LINUX_CLK_TCK = 100;

function clkTck(run) {
  try {
    const hz = Number(String(run('getconf', ['CLK_TCK']) ?? '').trim());
    if (Number.isInteger(hz) && hz > 0) return hz;
  } catch {
    // getconf is missing or failed
  }
  return LINUX_CLK_TCK;
}

/** Linux boot time (seconds) and ticks per second, for turning a /proc start tick into a date. Null when the boot time can't be read. */
export function linuxClock({ proc = '/proc', run = runText } = {}) {
  try {
    const btime = Number(/^btime\s+(\d+)/m.exec(fs.readFileSync(path.join(proc, 'stat'), 'utf8'))?.[1]);
    if (!Number.isFinite(btime) || btime <= 0) return null;
    return { btime, hz: clkTck(run) };
  } catch {
    return null;
  }
}

/**
 * A process start time as listProcesses reports it, as an ISO date for display (AH-0226), or null.
 * The raw value stays the one compared for pid reuse.
 */
export function startDate(start, { platform = process.platform, clock = null } = {}) {
  if (start == null || start === '') return null;
  let d;
  if (platform === 'linux') {
    const c = typeof clock === 'function' ? clock() : clock;
    if (!c || !/^\d+$/.test(String(start))) return null;
    d = new Date((c.btime + Number(start) / c.hz) * 1000);
  } else {
    d = new Date(start); // macOS lstart ("Sun Dec 6 16:40:00 2026", local time); Windows ISO
  }
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The program a process runs: the base name of its first word without extension, or of the script
 * for node/bun. A script called cli/index/main is named after its package folder.
 */
export function programName(argv) {
  const base = (p) => String(p || '').split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '').toLowerCase();
  let i = 0;
  if (['node', 'nodejs', 'bun'].includes(base(argv[0]))) {
    i = 1;
    while (i < argv.length && String(argv[i]).startsWith('-')) i++;
  }
  const word = argv[i];
  let name = base(word);
  if (['cli', 'index', 'main'].includes(name)) {
    const parts = String(word).split(/[\\/]/).slice(0, -1).reverse();
    name = (parts.find((p) => !['bin', 'dist', 'lib', 'src', 'build', ''].includes(p.toLowerCase())) || name).toLowerCase();
  }
  return { name, args: argv.slice(i + 1) };
}

/** The first word that isn't an option or an option's value (valued: options that take a value). */
const firstWord = (args, valued = []) => {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!a.startsWith('-')) return a;
    if (valued.includes(a)) i++;
  }
  return undefined;
};
// codex options that take a value (codex --help): they can come before its exec subcommand.
const CODEX_VALUED = ['-a', '--ask-for-approval', '-c', '--config', '-m', '--model', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '-i', '--image', '--enable', '--disable', '--add-dir', '--oss-provider', '--local-provider'];

/**
 * The AI whose headless job command this process runs, or null. matchers: { agent: (name, args) => bool },
 * from RUNNERS[*].jobMatch. Only the program name and its own options count, never other text.
 */
export function matchJob(proc, matchers) {
  const { name, args } = programName(proc.argv || []);
  for (const [agent, match] of Object.entries(matchers)) {
    if (match(name, args)) return agent;
  }
  return null;
}

/** Shared by RUNNERS: does an option appear among the program's own words? */
export const jobMatchers = {
  claude: (name, args) => ['claude', 'claude-code'].includes(name) && (args.includes('-p') || args.includes('--print')),
  codex: (name, args) => name === 'codex-linux-sandbox' || (name === 'codex' && firstWord(args, CODEX_VALUED) === 'exec'),
  antigravity: (name, args) => name === 'agy' && args.includes('-p'),
  grok: (name, args) => name === 'grok' && args.includes('--prompt-file'),
  muse: (name, args) => name === 'muse' && firstWord(args) === 'exec',
};

// ---- the register ----

const SAFE_AGENT_RE = /^[a-z][a-z0-9-]*$/;
const SAFE_RUN_ID_RE = /^r-[a-z0-9-]+$/;
const RESERVATION_FILE_RE = /^res-([a-z][a-z0-9-]*)-(r-[a-z0-9-]+)\.json$/;
const LEGACY_FILE_RE = /^([a-z][a-z0-9-]*)-(\d+)\.json$/;

export function reservationPath(agent, runId, dir = jobsDir()) {
  if (!SAFE_AGENT_RE.test(String(agent || ''))) throw new Error(`invalid reservation agent "${agent}"`);
  if (!SAFE_RUN_ID_RE.test(String(runId || ''))) throw new Error(`invalid reservation runId "${runId}"`);
  return path.join(dir, `res-${agent}-${runId}.json`);
}

export function launchFile(agent, runId, dir = jobsDir()) {
  return path.join(dir, `.launch-${agent}-${runId}.json`);
}

function writeAtomicJson(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.tmp-${crypto.randomUUID()}.json`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Writes or atomically replaces a versioned AH-0164 reservation entry in `<hubDir>/runs/jobs/`. */
export function writeReservation(entry, { dir = jobsDir() } = {}) {
  const record = {
    version: 2,
    runId: entry.runId,
    computer: entry.computer || os.hostname(),
    task: entry.task ?? null,
    project: entry.project ?? null,
    agent: entry.agent,
    kind: entry.kind ?? 'work',
    folder: entry.folder ? canonicalFolder(entry.folder) : null,
    githubMode: entry.githubMode ?? null,
    reservedAt: new Date(entry.reservedAt || Date.now()).toISOString(),
    updatedAt: new Date(entry.updatedAt || entry.reservedAt || Date.now()).toISOString(),
    state: entry.state || 'reserved',
    fake: Boolean(entry.fake),
    trackExit: Boolean(entry.trackExit),
    promptFile: entry.promptFile ?? null,
    log: entry.log ?? null,
    supervisor: entry.supervisor ?? null,
    runner: entry.runner ?? null,
    descendants: Array.isArray(entry.descendants) ? entry.descendants.slice(0, 32) : [],
  };
  const file = reservationPath(record.agent, record.runId, dir);
  writeAtomicJson(file, record);
  return record;
}

export function readReservation(agent, runId, { dir = jobsDir() } = {}) {
  try {
    const file = reservationPath(agent, runId, dir);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed?.runId === runId ? parsed : null;
  } catch (e) {
    if (e.code === 'ENOENT' || /invalid reservation/.test(e.message)) return null;
    throw e;
  }
}

export function updateReservation(agent, runId, patchOrFn, { dir = jobsDir(), now = new Date() } = {}) {
  const current = readReservation(agent, runId, { dir });
  if (!current) return null;
  const patch = typeof patchOrFn === 'function' ? patchOrFn(current) : patchOrFn;
  if (!patch) return null;
  return writeReservation({ ...current, ...patch, runId: current.runId, agent: current.agent, updatedAt: now.toISOString() }, { dir });
}

export function removeReservation(agent, runId, { dir = jobsDir() } = {}) {
  try {
    const file = reservationPath(agent, runId, dir);
    const current = readReservation(agent, runId, { dir });
    if (current && current.runId !== runId) return false;
    fs.rmSync(file, { force: true });
    fs.rmSync(launchFile(agent, runId, dir), { force: true });
    return Boolean(current);
  } catch {
    return false;
  }
}

/** Records a legacy job hub started. Returns the entry, or throws (the backstop scan still finds the job). */
export function recordJob({ agent, task, project, kind, pid, startedAt, log }, { dir = jobsDir(), startOf = procStartOf } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('no process id');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry = { agent, task, project, kind, pid, startedAt: new Date(startedAt).toISOString(), log: log || null, procStart: startOf(pid) };
  fs.writeFileSync(path.join(dir, `${agent}-${pid}.json`), `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return entry;
}

/** 'alive', 'dead' or 'unknown' for a pid, or for a process group when given -pgid (POSIX). */
export function processState(target, { kill = process.kill.bind(process) } = {}) {
  try {
    kill(target, 0);
    return 'alive';
  } catch (e) {
    return e.code === 'ESRCH' ? 'dead' : e.code === 'EPERM' ? 'alive' : 'unknown';
  }
}

function matchesReservationPointer(proc, entry) {
  const argv = proc?.argv || [];
  if (!argv.length) return false;
  return argv.some((arg) => {
    const text = String(arg || '');
    return (entry.promptFile && text.includes(entry.promptFile))
      || (entry.runId && text.includes(entry.runId));
  });
}

function collectJobMembers(procs, seeds, groupLeaders = []) {
  const members = new Map();
  for (const p of seeds) if (p) members.set(p.pid, p);
  const leaderSet = new Set(groupLeaders.filter((id) => Number.isInteger(id) && id > 1));
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of procs) {
      if (members.has(p.pid)) continue;
      const inGroup = (p.pgid && leaderSet.has(p.pgid)) || (p.sid && leaderSet.has(p.sid));
      const childOfMember = p.ppid > 1 && members.has(p.ppid);
      if (inGroup || childOfMember) {
        members.set(p.pid, p);
        if (p.pid > 1) leaderSet.add(p.pid);
        changed = true;
      }
    }
  }
  return [...members.values()];
}

/**
 * Every live job on this computer that holds an AI. Returns
 * { jobs: [{ agent, task, project, kind, pid, startedAt, registered, why, ... }], problems: [text], allBusy: reason|null }.
 * When `prune` is true (default for direct mutating callers), confirmed dead entries are deleted.
 */
export function liveJobs({
  settings = DEFAULT_JOBS,
  matchers = jobMatchers,
  dir = jobsDir(),
  list = listProcesses,
  state = processState,
  startOf = procStartOf,
  platform = process.platform,
  clock = linuxClock,
  now = new Date(),
  prune = true,
  fakeAlive = null,
  tasksById = null,
  computer = null,
  onlyRunId = null,
} = {}) {
  const jobs = [];
  const problems = [];
  let allBusy = null;
  let procs = null;
  let procListTried = false;
  let procListError = null;

  const ensureProcs = () => {
    if (!procListTried) {
      procListTried = true;
      try {
        procs = list();
      } catch (e) {
        procListError = e;
      }
    }
    return { ok: !procListError, procs, error: procListError };
  };

  if (settings.countUnregistered) {
    const res = ensureProcs();
    if (!res.ok) {
      allBusy = `couldn't list this computer's processes (${res.error.message}), so every AI counts as busy`;
      problems.push(allBusy);
    }
  }

  const registered = new Set();
  let names = [];
  let dirReadError = null;
  try {
    names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  } catch (e) {
    dirReadError = e;
    allBusy = allBusy || `couldn't read the job register ${dir} (${e.message}), so every AI counts as busy`;
    problems.push(allBusy);
  }

  // 1. Mandatory accounting for versioned AH-0164 reservations (`res-*.json`), even when legacy switches are off.
  for (const name of names) {
    if (name.startsWith('.tmp-') || name.startsWith('.launch-')) continue;
    const resMatch = name.match(RESERVATION_FILE_RE);
    if (onlyRunId && resMatch?.[2] !== onlyRunId) continue;
    if (!resMatch && !name.startsWith('res-')) continue;
    const file = path.join(dir, name);
    const agentFromName = resMatch?.[1] || null;
    const runIdFromName = resMatch?.[2] || null;
    let entry;
    try {
      entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!entry || entry.version !== 2 || entry.agent !== agentFromName || entry.runId !== runIdFromName
        || !['reserved', 'launching', 'running'].includes(entry.state)) {
        throw new Error('not a valid reservation entry');
      }
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      const why = `the job reservation file ${name} can't be read (${e.message})`;
      problems.push(agentFromName ? `${agentFromName} counts as busy: ${why}` : `${why}; every AI counts as busy`);
      allBusy ||= why;
      if (agentFromName) {
        jobs.push({
          runId: runIdFromName, agent: agentFromName, task: null, project: null, kind: null, folder: null,
          githubMode: null, hasKnownMode: false, state: 'running', pid: null, startedAt: null, registered: true, why,
        });
      }
      continue;
    }

    if (computer && entry.computer !== computer) continue;

    // Injected fake `spawnFn` test seam: uses `fakeAlive` (or `pidAlive`) without OS `procStart` mismatch.
    if (entry.fake) {
      const checkFake = fakeAlive || pidAlive;
      const pid = entry.runner?.pid ?? null;
      if (pid === null) {
        const age = now.getTime() - Date.parse(entry.reservedAt);
        if (!Number.isFinite(age) || age > START_GRACE_MS) {
          if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
          continue;
        }
      } else {
        if (!checkFake(pid)) {
          if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
          continue;
        }
        if (!entry.trackExit && tasksById && entry.task) {
          const t = tasksById.get(entry.task);
          if (!t?.run || (t.run.id && t.run.id !== entry.runId)) {
            if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
            continue;
          }
        }
        registered.add(pid);
      }
      jobs.push({
        runId: entry.runId,
        agent: entry.agent,
        task: entry.task ?? null,
        project: entry.project ?? null,
        kind: entry.kind ?? null,
        folder: entry.folder ?? null,
        githubMode: entry.githubMode ?? null,
        hasKnownMode: true,
        state: entry.state,
        fake: true,
        pid,
        startedAt: entry.reservedAt ?? null,
        registered: true,
        why: null,
        trackedPids: pid ? [pid] : [],
      });
      continue;
    }

    if (entry.state === 'reserved') {
      const reservedMs = Date.parse(entry.reservedAt);
      const age = now.getTime() - reservedMs;
      if (!Number.isFinite(age)) {
        const why = `reservation ${entry.runId} has an invalid timestamp`;
        problems.push(`${entry.agent} counts as busy: ${why}`);
        jobs.push({
          runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
          kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
          hasKnownMode: true, state: 'reserved', pid: null, startedAt: null, registered: true, why, trackedPids: [],
        });
        continue;
      }
      if (age <= START_GRACE_MS) {
        jobs.push({
          runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
          kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
          hasKnownMode: true, state: 'reserved', pid: null, startedAt: entry.reservedAt, registered: true, why: null, trackedPids: [],
        });
        continue;
      }
      // Abandoned `reserved` past START_GRACE_MS: reconcile against process list before freeing.
      const res = ensureProcs();
      if (!res.ok) {
        const why = `expired reservation ${entry.runId} couldn't be reconciled (${res.error.message})`;
        problems.push(`${entry.agent} counts as busy: ${why}`);
        jobs.push({
          runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
          kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
          hasKnownMode: true, state: 'reserved', pid: null, startedAt: entry.reservedAt, registered: true, why, trackedPids: [],
        });
        continue;
      }
      const matchedProcs = collectJobMembers(res.procs, res.procs.filter((p) => matchesReservationPointer(p, entry)));
      if (!matchedProcs.length) {
        if (prune) removeReservation(entry.agent, entry.runId, { dir });
        continue;
      }
      for (const mp of matchedProcs) registered.add(mp.pid);
      if (prune) {
        try {
          writeReservation({
            ...entry,
            state: 'running',
            runner: { pid: matchedProcs[0].pid, procStart: matchedProcs[0].start ?? null, pgid: matchedProcs[0].pgid ?? null, sid: matchedProcs[0].sid ?? null },
            descendants: matchedProcs.slice(1, 33).map((p) => ({ pid: p.pid, procStart: p.start ?? null, pgid: p.pgid ?? null, sid: p.sid ?? null })),
            updatedAt: now.toISOString(),
          }, { dir });
        } catch { /* best effort */ }
      }
      jobs.push({
        runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
        kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
        hasKnownMode: true, state: 'running', pid: matchedProcs[0].pid, startedAt: entry.reservedAt,
        registered: true, why: null, trackedPids: matchedProcs.map((p) => p.pid),
      });
      continue;
    }

    if (entry.state === 'launching') {
      const sup = entry.supervisor;
      let supVerifiedAlive = false;
      let supReused = false;
      let why = null;

      if (sup?.pid) {
        const supState = procs ? (procs.some((p) => p.pid === sup.pid) ? 'alive' : 'dead') : state(sup.pid);
        if (supState === 'unknown') {
          supVerifiedAlive = true;
          why = `can't tell whether supervisor process ${sup.pid} is running`;
        } else if (supState === 'alive') {
          const nowSupStart = procs ? (procs.find((p) => p.pid === sup.pid)?.start ?? null) : startOf(sup.pid);
          if (sup.procStart && nowSupStart && sup.procStart !== nowSupStart) {
            supReused = true;
          } else {
            supVerifiedAlive = true;
            if (!sup.procStart || !nowSupStart) why = `the start time of supervisor process ${sup.pid} can't be read`;
          }
        }
      }

      if (supVerifiedAlive) {
        if (procs) {
          const linked = collectJobMembers(procs, procs.filter((proc) => matchesReservationPointer(proc, entry)));
          for (const member of linked) registered.add(member.pid);
        }
        registered.add(sup.pid);
        if (entry.runner?.pid) registered.add(entry.runner.pid);
        if (why) problems.push(`${entry.agent} counts as busy: ${why}`);
        jobs.push({
          runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
          kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
          hasKnownMode: true, state: 'launching', pid: entry.runner?.pid ?? sup.pid, startedAt: entry.reservedAt,
          registered: true, why, supervisor: sup, runner: entry.runner ?? null,
          trackedPids: [sup.pid, ...(entry.runner?.pid ? [entry.runner.pid] : [])],
        });
        continue;
      }

      // Supervisor disappeared during `launching`: reconcile with process list even if `countUnregistered` is off.
      const res = ensureProcs();
      if (!res.ok) {
        const failWhy = `supervisor for ${entry.runId} ended during launch and processes couldn't be listed (${res.error.message})`;
        problems.push(`${entry.agent} counts as busy: ${failWhy}`);
        jobs.push({
          runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
          kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
          hasKnownMode: true, state: 'launching', pid: sup?.pid ?? null, startedAt: entry.reservedAt,
          registered: true, why: failWhy, trackedPids: [],
        });
        continue;
      }
      const seeds = [];
      const groupLeaders = [];
      if (!supReused && sup?.pid) groupLeaders.push(sup.pid);
      if (entry.runner?.pid) {
        const rp = res.procs.find((p) => p.pid === entry.runner.pid);
        const rReused = Boolean(rp && entry.runner.procStart && rp.start && rp.start !== entry.runner.procStart);
        if (rp && !rReused) seeds.push(rp);
        if (!rReused) groupLeaders.push(entry.runner.pid);
      }
      for (const d of entry.descendants || []) {
        const dp = res.procs.find((p) => p.pid === d.pid);
        if (dp && (!d.procStart || !dp.start || dp.start === d.procStart)) seeds.push(dp);
      }
      for (const p of res.procs) {
        if (matchesReservationPointer(p, entry)) seeds.push(p);
      }
      const members = collectJobMembers(res.procs, seeds, groupLeaders);
      if (!members.length) {
        if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
        continue;
      }
      for (const mp of members) {
        registered.add(mp.pid);
        if (!mp.start) why ||= `the start time of process ${mp.pid} can't be read`;
      }
      if (prune) {
        try {
          writeReservation({
            ...entry,
            state: 'running',
            runner: entry.runner?.pid ? entry.runner : { pid: members[0].pid, procStart: members[0].start ?? null, pgid: members[0].pgid ?? null, sid: members[0].sid ?? null },
            descendants: members.slice(0, 32).map((p) => ({ pid: p.pid, procStart: p.start ?? null, pgid: p.pgid ?? null, sid: p.sid ?? null })),
            updatedAt: now.toISOString(),
          }, { dir });
        } catch { /* best effort */ }
      }
      if (why) problems.push(`${entry.agent} counts as busy: ${why}`);
      jobs.push({
        runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
        kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
        hasKnownMode: true, state: 'running', pid: members[0].pid, startedAt: entry.reservedAt,
        registered: true, why, runner: entry.runner ?? null, trackedPids: members.map((p) => p.pid),
      });
      continue;
    }

    // Enumerate members even when the optional scan for unrelated headless jobs is off.
    const reservationProcesses = ensureProcs();
    if (!reservationProcesses.ok) {
      const why = `reservation ${entry.runId} couldn't be reconciled (${reservationProcesses.error.message})`;
      problems.push(`${entry.agent} counts as busy: ${why}`);
      jobs.push({
        runId: entry.runId, agent: entry.agent, task: entry.task, project: entry.project,
        kind: entry.kind, folder: entry.folder, githubMode: entry.githubMode, hasKnownMode: true,
        state: 'running', pid: entry.runner?.pid ?? null, startedAt: entry.reservedAt, registered: true, why,
        supervisor: entry.supervisor, runner: entry.runner,
      });
      continue;
    }
    const rnr = entry.runner;
    const sup = entry.supervisor;
    let why = null;
    const seeds = [];
    const groupLeaders = [];
    if (rnr?.pid) {
      const rp = procs.find((p) => p.pid === rnr.pid);
      const reused = Boolean(rp && rnr.procStart && rp.start && rp.start !== rnr.procStart);
      if (rp && !reused) {
        seeds.push(rp);
        if (!rnr.procStart || !rp.start) why = `the start time of process ${rnr.pid} can't be read`;
      }
      if (!reused) groupLeaders.push(rnr.pid);
    }
    for (const d of entry.descendants || []) {
      const dp = procs.find((p) => p.pid === d.pid);
      if (dp && (!d.procStart || !dp.start || dp.start === d.procStart)) {
        seeds.push(dp);
        if (!d.procStart || !dp.start) why ||= `the start time of process ${dp.pid} can't be read`;
      }
    }
    for (const p of procs) {
      if (matchesReservationPointer(p, entry)) seeds.push(p);
    }
    const members = collectJobMembers(procs, seeds, groupLeaders);
    if (!members.length) {
      if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
      continue;
    }
    for (const mp of members) registered.add(mp.pid);
    if (sup?.pid) {
      const sp = procs.find((p) => p.pid === sup.pid);
      if (sp && (!sup.procStart || sp.start === sup.procStart)) registered.add(sp.pid);
    }
    if (prune) {
      const knownDescPids = new Set((entry.descendants || []).map((d) => d.pid));
      const extraMembers = members.filter((m) => m.pid !== rnr?.pid && !knownDescPids.has(m.pid));
      if (extraMembers.length) {
        try {
          writeReservation({
            ...entry,
            descendants: [...(entry.descendants || []), ...extraMembers.map((p) => ({ pid: p.pid, procStart: p.start ?? null, pgid: p.pgid ?? null, sid: p.sid ?? null }))].slice(0, 32),
            updatedAt: now.toISOString(),
          }, { dir });
        } catch { /* best effort */ }
      }
    }
    if (why) problems.push(`${entry.agent} counts as busy: ${why}`);
    jobs.push({
      runId: entry.runId, agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null,
      kind: entry.kind ?? null, folder: entry.folder ?? null, githubMode: entry.githubMode ?? null,
      hasKnownMode: true, state: 'running', pid: members.find((member) => member.pid === rnr?.pid)?.pid ?? members[0].pid, startedAt: entry.reservedAt,
      registered: true, why, supervisor: sup ?? null, runner: rnr ?? null,
      trackedPids: [...members.map((p) => p.pid), ...(sup?.pid && registered.has(sup.pid) ? [sup.pid] : [])],
    });
  }

  // 2. Legacy `<agent>-<pid>.json` register (controlled by `settings.countProcesses`).
  if (settings.countProcesses && !dirReadError) {
    for (const name of names) {
      if (name.startsWith('.tmp-') || name.startsWith('.launch-') || name.startsWith('res-')) continue;
      const file = path.join(dir, name);
      const fromName = name.match(LEGACY_FILE_RE);
      let entry;
      try {
        entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!entry || typeof entry.agent !== 'string' || !Number.isInteger(entry.pid)) throw new Error('not a job entry');
      } catch (e) {
        const agent = fromName?.[1] || null;
        const why = `the job register file ${name} can't be read (${e.message})`;
        problems.push(agent ? `${agent} counts as busy: ${why}` : `${why}; every AI counts as busy`);
        if (agent) jobs.push({ agent, task: null, project: null, kind: null, pid: Number(fromName[2]), startedAt: null, registered: true, hasKnownMode: false, why });
        else allBusy = allBusy || why;
        continue;
      }
      if (registered.has(entry.pid)) continue;
      const leader = procs ? (procs.some((p) => p.pid === entry.pid) ? 'alive' : 'dead') : state(entry.pid);
      const group = procs
        ? (procs.some((p) => p.pid !== entry.pid && (p.pgid === entry.pid || p.sid === entry.pid)) ? 'alive' : 'dead')
        : platform === 'win32' ? 'dead' : state(-entry.pid);
      let why = null;
      if (leader === 'dead' && group === 'dead') {
        if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* another hub process may have removed it */ } }
        continue;
      }
      if (leader === 'unknown' || (leader === 'dead' && group === 'unknown')) {
        why = `can't tell whether process ${entry.pid} is running`;
      } else if (leader === 'alive') {
        const nowStart = procs ? (procs.find((p) => p.pid === entry.pid)?.start ?? null) : startOf(entry.pid);
        if (entry.procStart && nowStart && nowStart !== entry.procStart) {
          if (prune) { try { fs.rmSync(file, { force: true }); } catch { /* fine */ } }
          continue;
        }
        if (!entry.procStart || !nowStart) why = `the start time of process ${entry.pid} can't be read`;
      }
      registered.add(entry.pid);
      jobs.push({
        agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null, kind: entry.kind ?? null,
        pid: entry.pid, startedAt: entry.startedAt ?? null, registered: true, hasKnownMode: false, why,
      });
      if (why) problems.push(`${entry.agent} counts as busy: ${why}`);
    }
  }

  // 3. Unregistered headless vendor processes (`settings.countUnregistered`).
  if (settings.countUnregistered && procs) {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const matched = new Map(); // pid -> agent
    for (const p of procs) {
      const agent = matchJob(p, matchers);
      if (agent) matched.set(p.pid, agent);
    }
    const owner = (p, agent) => {
      for (const id of [p.pgid, p.sid]) if (id && id !== p.pid && (registered.has(id) || matched.get(id) === agent)) return id;
      const seen = new Set([p.pid]);
      for (let q = byPid.get(p.ppid); q && !seen.has(q.pid); q = byPid.get(q.ppid)) {
        seen.add(q.pid);
        if (registered.has(q.pid) || matched.get(q.pid) === agent) return q.pid;
      }
      return null;
    };
    let clockRead;
    const readClock = () => (clockRead === undefined ? (clockRead = typeof clock === 'function' ? clock() : clock) : clockRead);
    for (const [pid, agent] of matched) {
      if (registered.has(pid)) continue;
      const p = byPid.get(pid);
      if (owner(p, agent) !== null) continue;
      jobs.push({
        agent, task: null, project: null, kind: null, pid,
        startedAt: startDate(p.start, { platform, clock: readClock }),
        registered: false, hasKnownMode: false,
        why: `unregistered ${agent} process ${pid}: ${p.argv.slice(0, 3).join(' ')}`,
      });
    }
  }
  return { jobs, problems, allBusy, checkedAt: now };
}

/**
 * Unified occupancy snapshot merging reservations, legacy register records, local live leases,
 * and the process scan. Deduplicates by `runId` first, then verified process identity / `pid`,
 * then matching legacy lease + job record.
 */
export function jobSnapshot({
  settings = DEFAULT_JOBS,
  tasks = [],
  folders = {},
  computer = os.hostname(),
  liveLease = () => false,
  fakeAlive = null,
  prune = false,
  scan = null,
  ...scanOpts
} = {}) {
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  let baseScan = liveJobs({ settings: scan ? { countProcesses: false, countUnregistered: false } : settings,
    prune, fakeAlive, tasksById, computer, ...scanOpts });
  if (scan) {
    const registeredPids = new Set(baseScan.jobs.flatMap((job) => [job.pid, ...(job.trackedPids || [])]).filter(Boolean));
    baseScan = {
      ...baseScan, jobs: [...baseScan.jobs, ...scan.jobs.filter((job) => !registeredPids.has(job.pid))],
      problems: [...baseScan.problems, ...scan.problems], allBusy: baseScan.allBusy || scan.allBusy,
    };
  }
  const merged = baseScan.jobs.map((j) => ({
    ...j,
    folder: j.folder ?? (j.project && folders[j.project] ? canonicalFolder(folders[j.project]) : null),
  }));

  const byRunId = new Map();
  const byPid = new Map();
  for (const item of merged) {
    if (item.runId) byRunId.set(item.runId, item);
    if (item.pid) byPid.set(item.pid, item);
    for (const tp of item.trackedPids || []) byPid.set(tp, item);
  }

  for (const t of tasks) {
    if (!t.run || (t.run.computer || computer) !== computer || !liveLease(t.run)) continue;
    const runId = t.run.id ?? null;
    const pid = t.run.pid ?? null;
    const existing = (runId && byRunId.get(runId))
      || (pid && !runId && byPid.get(pid))
      || (!runId && !pid ? merged.find((j) => !j.runId && j.registered && j.task === t.id && j.agent === t.run.agent) : null);
    if (existing) {
      existing.task ??= t.id;
      existing.project ??= t.project;
      existing.kind ??= t.run.kind ?? null;
      existing.folder ??= folders[t.project] ? canonicalFolder(folders[t.project]) : null;
      if (!existing.hasKnownMode && Object.hasOwn(t.run, 'githubMode')) {
        existing.githubMode = t.run.githubMode ?? null;
        existing.hasKnownMode = true;
      } else if (!existing.hasKnownMode) {
        existing.githubMode = null;
        existing.hasKnownMode = true;
      }
      existing.leaseLive = true;
      continue;
    }
    const startedIso = t.run.startedAt instanceof Date
      ? t.run.startedAt.toISOString()
      : (t.run.startedAt ? new Date(t.run.startedAt).toISOString() : null);
    const leaseItem = {
      runId,
      agent: t.run.agent,
      task: t.id,
      project: t.project,
      kind: t.run.kind ?? null,
      folder: folders[t.project] ? canonicalFolder(folders[t.project]) : null,
      githubMode: t.run.githubMode ?? null,
      hasKnownMode: true,
      state: pid ? 'running' : 'reserved',
      pid,
      startedAt: startedIso,
      registered: true,
      leaseLive: true,
      why: null,
    };
    merged.push(leaseItem);
    if (runId) byRunId.set(runId, leaseItem);
    if (pid) byPid.set(pid, leaseItem);
  }

  const countsByAgent = new Map();
  const activeTasks = new Map();
  for (const item of merged) {
    if (item.agent) countsByAgent.set(item.agent, (countsByAgent.get(item.agent) || 0) + 1);
    if (item.task) activeTasks.set(item.task, item);
  }

  return {
    jobs: merged,
    problems: baseScan.problems,
    allBusy: baseScan.allBusy,
    checkedAt: baseScan.checkedAt || new Date(),
    countsByAgent,
    activeTasks,
  };
}

/**
 * The jobs dispatch counts: the real register and process scan, or none (for legacy unit tests).
 */
export const REAL_JOBS = Object.freeze({
  isReal: true,
  scan: (settings, extra = {}) => liveJobs({ settings, prune: false, ...extra }),
  record: (entry) => recordJob(entry),
});

export const NO_JOBS = Object.freeze({
  isNoop: true,
  scan: () => ({ jobs: [], problems: [], allBusy: null }),
  record: () => null,
});

const ago = (from, now) => {
  const t = from ? new Date(from).getTime() : NaN;
  if (!Number.isFinite(t)) return 'unknown time';
  const m = Math.max(0, Math.round((now.getTime() - t) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/** A display start time, or '' when the date is unknown. Minute precision matches ago(). */
const startedLabel = (from) => {
  const t = from ? new Date(from).getTime() : NaN;
  if (!Number.isFinite(t)) return '';
  return `started ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC, `;
};

/**
 * Lines for hub status: each live job on this computer, occupied vs configured limits, and AIs
 * another computer is also running (cross-computer counting belongs to AH-0177).
 */
export function jobStatusLines(scan, tasks, { computer, now = new Date(), isLive = () => true, caps = null, maxJobs = null } = {}) {
  const lines = [];
  for (const j of scan.jobs) {
    const t = j.task ? tasks.find((x) => x.id === j.task) : null;
    let state = '';
    if (!j.registered) state = ' (unregistered: not started by this hub, or left over from a job; it holds the AI until it ends)';
    else if (j.state === 'reserved' || j.state === 'launching') state = ` (${j.state}: starting up)`;
    else if (j.task && !t) state = ' (lingering: its task is closed)';
    else if (t && (!t.run || (j.runId ? t.run.id !== j.runId : t.run.pid !== j.pid))) state = ` (lingering: its task moved on to ${t.phase})`;
    if (j.why && j.registered) state += ` (${j.why})`;
    const procLabel = j.pid ? `process ${j.pid}` : `reservation ${j.runId || 'pending'}`;
    lines.push(`  ${j.agent}: ${j.task || 'no task'}, ${procLabel}, running ${ago(j.startedAt, now)}${state}`);
  }
  if (scan.allBusy) lines.push(`  every AI counts as busy: ${scan.allBusy}`);
  for (const t of tasks) {
    if (t.run?.computer && t.run.computer !== computer && isLive(t.run)) {
      lines.push(`  ${t.run.agent} is also running on ${t.run.computer} (${t.id}). Each computer counts only its own jobs until AH-0177, so run the loop on one computer.`);
    }
  }
  const headingBits = [];
  if (Number.isInteger(maxJobs) && maxJobs > 0) headingBits.push(`${scan.jobs.length}/${maxJobs} maxJobs`);
  if (caps) {
    const counts = new Map();
    for (const j of scan.jobs) if (j.agent) counts.set(j.agent, (counts.get(j.agent) || 0) + 1);
    headingBits.push(RUNNER_ORDER.map((a) => `${a} ${counts.get(a) || 0}/${caps[a] ?? DEFAULT_MAX_PARALLEL}`).join(', '));
  }
  const heading = headingBits.length
    ? `Jobs on this computer (${headingBits.join('; ')})`
    : 'Jobs on this computer (per-AI parallel caps)';
  if (!lines.length && !caps) return [];
  if (!lines.length && caps) return ['', heading, '  (none running)'];
  return ['', heading, ...lines];
}

/** hub doctor's "Jobs" checks, comparing observed counts against each runner's effective `maxParallel` cap. */
export function jobDoctorChecks(scan, settings, { caps = null } = {}) {
  const G = 'Jobs';
  const out = [];
  if (settings.countProcesses === false) {
    out.push({
      group: G, status: 'fix', label: 'jobs.countProcesses',
      detail: 'off, so legacy pre-upgrade `<agent>-<pid>.json` job entries are ignored while new Hub reservations still count',
      fix: 'set jobs.countProcesses to true in ~/.agent-hub/config.json',
    });
  }
  if (settings.countUnregistered === false) {
    out.push({
      group: G, status: 'fix', label: 'jobs.countUnregistered',
      detail: 'off, so unregistered headless AI processes are not counted toward agents.<ai>.maxParallel (new Hub reservations still count)',
      fix: 'set jobs.countUnregistered to true in ~/.agent-hub/config.json',
    });
  }
  const counts = new Map();
  for (const j of scan.jobs) counts.set(j.agent, (counts.get(j.agent) || 0) + 1);
  for (const [agent, n] of counts) {
    const cap = caps?.[agent] ?? DEFAULT_MAX_PARALLEL;
    if (n > cap) {
      const pids = scan.jobs.filter((j) => j.agent === agent).map((j) => j.pid ?? j.runId).join(', ');
      out.push({
        group: G, status: 'fix', label: agent,
        detail: `${n} live jobs at once (processes ${pids}); exceeds agents.${agent}.maxParallel (${cap})`,
        fix: 'report it as a hub bug, and stop the extra process if it is left over',
      });
    }
  }
  for (const j of scan.jobs.filter((x) => !x.registered)) {
    out.push({
      group: G, status: 'fix', label: `${j.agent} process ${j.pid}`,
      detail: `${j.why}; ${startedLabel(j.startedAt)}running ${ago(j.startedAt, scan.checkedAt || new Date())}; it holds ${j.agent} until it ends`,
      fix: `if it's left over from a finished job, stop it (kill ${j.pid}); hub never stops it itself`,
    });
  }
  for (const p of scan.problems.filter((x) => !scan.jobs.some((j) => !j.registered && x.includes(`process ${j.pid}:`)))) {
    out.push({
      group: G, status: 'fix', label: 'Check',
      detail: p,
      fix: 'fix the cause, or ask for help; until then hub starts no job for that AI',
    });
  }
  if (!out.length) {
    out.push({
      group: G, status: 'ok', label: 'Live jobs',
      detail: scan.jobs.length ? scan.jobs.map((j) => `${j.agent} (${j.task || 'no task'})`).join(', ') : 'none running',
    });
  }
  return out;
}

// ---- AH-0232: is this hub process an AI's job? (for person-only commands) ----

export const DEFAULT_PERSON = Object.freeze({ checkProcesses: true, operatorUid: null });

/** The "person" settings in config.json, checked. */
export function personSettings(config) {
  const person = config?.person;
  if (person !== undefined && person !== null && (typeof person !== 'object' || Array.isArray(person))) {
    throw new HubError('The "person" setting in ~/.agent-hub/config.json must be an object, e.g. { "checkProcesses": true }.');
  }
  const v = person?.checkProcesses ?? DEFAULT_PERSON.checkProcesses;
  if (typeof v !== 'boolean') throw new HubError(`person.checkProcesses in ~/.agent-hub/config.json must be true or false (default true), not ${JSON.stringify(v)}.`);
  // AH-0241: once AI jobs run as their own OS user, person-only commands also require the operator's uid.
  const uid = person?.operatorUid ?? DEFAULT_PERSON.operatorUid;
  if (uid !== null && !(Number.isSafeInteger(uid) && uid >= 0)) {
    throw new HubError(`person.operatorUid in ~/.agent-hub/config.json must be a user ID (a whole number, e.g. 1000) or null (default null, no uid check), not ${JSON.stringify(uid)}.`);
  }
  return { checkProcesses: v, operatorUid: uid };
}

// ---- AH-0241: run AI jobs as a separate OS user ----

/** jobs.runAs: the OS user AI jobs run as. "" (default) means the user running hub, as today. */
export function runAsSetting(config) {
  const v = config?.jobs?.runAs ?? '';
  if (typeof v !== 'string' || (v && !/^[a-z_][a-z0-9_-]{0,31}$/.test(v))) {
    throw new HubError(`jobs.runAs in ~/.agent-hub/config.json must be a Linux user name such as "hub-ai", or "" (default: the user running hub), not ${JSON.stringify(v)}.`);
  }
  return v;
}

/** AH-0241: where the hub job broker listens (jobs.brokerSocket), or "" when there is none. */
export function brokerSocketSetting(config) {
  const v = config?.jobs?.brokerSocket ?? '';
  if (typeof v !== 'string' || (v && (!v.startsWith('/') || v.includes('\0') || v.length > 100))) {
    throw new HubError(`jobs.brokerSocket in ~/.agent-hub/config.json must be an absolute path of up to 100 characters such as "/run/agent-hub/broker.sock", or "", not ${JSON.stringify(v)}.`);
  }
  return v;
}

/**
 * AH-0241: jobs.shareDir, the folder where hub puts files an AI job running as jobs.runAs must read
 * (review packets), or "". It belongs to the operator, with group jobs.runAs (setgid) and no access for others.
 */
export function shareDirSetting(config) {
  const v = config?.jobs?.shareDir ?? '';
  if (typeof v !== 'string' || (v && (!path.posix.isAbsolute(v) || v.includes('\0') || path.posix.resolve(v) === '/'))) {
    throw new HubError(`jobs.shareDir in ~/.agent-hub/config.json must be an absolute folder path such as "/srv/agent-hub/share", or "", not ${JSON.stringify(v)}.`);
  }
  return v;
}

/** Why jobs.shareDir can't be used, or null: it must be an existing folder its group can read and others can't reach. */
export function shareDirProblem(dir, { stat = fs.statSync } = {}) {
  let st;
  try {
    st = stat(dir);
  } catch {
    return `jobs.shareDir ${dir} doesn't exist.`;
  }
  if (!st.isDirectory()) return `jobs.shareDir ${dir} isn't a folder.`;
  const mode = st.mode & 0o7777;
  if (mode & 0o007) return `jobs.shareDir ${dir} is open to every user (mode ${mode.toString(8)}); set it to 2750.`;
  if ((mode & 0o050) !== 0o050) return `jobs.shareDir ${dir} can't be read by its group (mode ${mode.toString(8)}); set it to 2750 with group jobs.runAs.`;
  return null;
}

/** Where hub writes review packets: jobs.shareDir when jobs run as another user, else hub's own runs folder. */
export function packetRunsDir(config) {
  if (!runAsSetting(config)) return path.join(hubDir(), 'runs');
  return shareDirSetting(config) || path.join(hubDir(), 'runs');
}

/** AH-0241 step 4: where the root-owned wrapper (scripts/hub-job) that starts jobs as jobs.runAs is installed. */
export const JOB_WRAPPER = '/usr/local/libexec/hub-job';

/** Why the installed wrapper can't be trusted, or null. It must be a root-owned file no one else can change. */
export function wrapperProblem({ file = JOB_WRAPPER, stat = fs.statSync } = {}) {
  let st;
  try {
    st = stat(file);
  } catch {
    return `${file} isn't installed. Copy scripts/hub-job there, owned by root, mode 755 (see docs/plans/AH-0241-separate-ai-user.md).`;
  }
  if (!st.isFile()) return `${file} isn't a file.`;
  if (st.uid !== 0) return `${file} must be owned by root.`;
  if (st.mode & 0o022) return `${file} can be changed by users other than root (mode ${(st.mode & 0o777).toString(8)}); set it to 755.`;
  return null;
}

/**
 * Why jobs can't start because of jobs.runAs, or null (also null when it isn't set). With it set,
 * everything needed to run jobs as that user must be in place, or no job starts (fails closed).
 */
export function runAsBlock(config, { platform = process.platform, checkWrapper = wrapperProblem, checkShare = shareDirProblem, env = process.env } = {}) {
  let user;
  let share;
  try {
    user = runAsSetting(config);
    // A command the broker runs for an AI job (AH-0241) runs as the operator. Without jobs.runAs a
    // job it started would run as the operator too, with the operator's files and keys: never.
    if (!user && env.HUB_BROKERED === '1') return 'jobs.runAs isn\'t set, so a job started through the job broker would run as this computer\'s operator; no job starts from an AI job until jobs.runAs names the AI account.';
    if (!user) return null;
    if (platform !== 'linux') return `jobs.runAs is "${user}", but running AI jobs as another user works on Linux only, so no job starts.`;
    if (!brokerSocketSetting(config)) return `jobs.runAs is "${user}", but jobs.brokerSocket isn't set, so its jobs couldn't reach the hub and none starts. Set it (for example "/run/agent-hub/broker.sock") and run hub broker.`;
    // The wrapper (scripts/hub-job) only accepts a socket in /run/agent-hub; anything else would fail every job.
    const sock = brokerSocketSetting(config);
    if (!/^\/run\/agent-hub\/[A-Za-z0-9._-]+\.sock$/.test(sock)) return `jobs.runAs is "${user}", but jobs.brokerSocket is "${sock}": jobs run as another user need a socket in /run/agent-hub (for example "/run/agent-hub/broker.sock"), the only place the job wrapper accepts. No job starts until it is.`;
    share = shareDirSetting(config);
    if (!share) return `jobs.runAs is "${user}", but jobs.shareDir isn't set, so its reviews couldn't read their pull request copies and no job starts. Set it (for example "/srv/agent-hub/share", group ${user}, mode 2750).`;
  } catch (e) {
    return e.message;
  }
  const shareWhy = checkShare(share);
  if (shareWhy) return `jobs.runAs is "${user}", but ${shareWhy} No job starts until it is.`;
  const why = checkWrapper();
  return why ? `jobs.runAs is "${user}", but ${why} No job starts until it is.` : null;
}

/**
 * Linux: is this process inside a user or nested PID namespace (a sandbox such as Codex's bwrap)?
 * There, other processes are hidden, so the ancestry check can't see the job. Unreadable: true (fail closed).
 */
export function inSandbox({ proc = '/proc', platform = process.platform } = {}) {
  if (platform !== 'linux') return { sandbox: false, why: null };
  let file = path.join(proc, 'self', 'uid_map');
  try {
    // 1. A user namespace (Codex's bwrap: "1000 0 1").
    const map = fs.readFileSync(file, 'utf8').trim().split(/\s+/).join(' ');
    if (map !== '0 0 4294967295') return { sandbox: true, why: `a user namespace (uid_map "${map}")` };
    // 2. A nested PID namespace without a fresh /proc (NSpid lists one PID per level). Horizontal whitespace only,
    // so an empty "NSpid:" can't capture the next line.
    file = path.join(proc, 'self', 'status');
    const status = fs.readFileSync(file, 'utf8');
    const line = /^NSpid:[ \t]*(.*)$/m.exec(status);
    if (!line) return { sandbox: true, why: `${file} has no NSpid line` };
    const pids = line[1].trim().split(/[ \t]+/).filter(Boolean);
    if (!pids.length || pids.some((x) => !/^[1-9]\d*$/.test(x))) return { sandbox: true, why: `${file} has an invalid NSpid line ("${line[1].trim()}")` };
    if (pids.length > 1) return { sandbox: true, why: `a nested PID namespace (NSpid "${pids.join(' ')}")` };
    // 3. Heuristic: with a fresh /proc the namespace's PID 1 is bwrap or the command, not the host's init.
    file = path.join(proc, '1', 'comm');
    const comm = fs.readFileSync(file, 'utf8').trim();
    if (comm !== 'systemd' && comm !== 'init') return { sandbox: true, why: `PID 1 is "${comm}", not systemd or init (heuristic for a fresh /proc PID namespace)` };
    return { sandbox: false, why: null };
  } catch (e) {
    return { sandbox: true, why: `${file} can't be read (${e.code || e.message})` };
  }
}

const SUPERVISOR = (() => {
  try {
    return fs.realpathSync(new URL('./supervisor.js', import.meta.url));
  } catch {
    return null;
  }
})();
const realOr = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** hub's job supervisor (AH-0164): node running this package's src/supervisor.js. */
export function isSupervisor(argv, supervisor = SUPERVISOR) {
  if (!supervisor || !Array.isArray(argv)) return false;
  const words = argv.map(String);
  if (!['node', 'nodejs', 'node.exe'].includes(path.basename(words[0] || '').toLowerCase())) return false;
  const script = words.slice(1).find((w) => !w.startsWith('-'));
  return Boolean(script) && realOr(script) === supervisor;
}

/**
 * Whether a hub process runs inside an AI's hub job: an ancestor (in this user's processes), or the
 * leader of its own session or process group, is a runner's headless job command or hub's job
 * supervisor. Returns { job: { agent, pid } | null, problem: string | null }.
 */
export function insideHubJob({ pid = process.pid, list = listProcesses, matchers = jobMatchers, supervisor = SUPERVISOR } = {}) {
  let procs;
  try {
    procs = list();
  } catch (e) {
    return { job: null, problem: `couldn't list this computer's processes (${e.message})` };
  }
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const self = byPid.get(pid);
  if (!self) return { job: null, problem: `this hub process (${pid}) isn't in the process list` };
  const jobOf = (p) => (isSupervisor(p.argv, supervisor) ? 'hub supervisor' : matchJob(p, matchers));
  const seen = new Set([pid]);
  for (let q = byPid.get(self.ppid); q && !seen.has(q.pid); q = byPid.get(q.ppid)) {
    seen.add(q.pid);
    const agent = jobOf(q);
    if (agent) return { job: { agent, pid: q.pid }, problem: null };
  }
  for (const id of [self.sid, self.pgid]) {
    const leader = id && id !== pid ? byPid.get(id) : null;
    const agent = leader && jobOf(leader);
    if (agent) return { job: { agent, pid: leader.pid }, problem: null };
  }
  return { job: null, problem: null };
}
