// AH-0219: one job per AI counts live processes, not only task leases.
// A register of the jobs hub started on this computer, plus a backstop scan of this user's processes
// for each AI's headless job command. Plan and spec: docs/plans/AH-0219-live-job-cap.md,
// docs/specs/AH-0219-live-job-cap.md. When unsure, an AI counts as busy (fail closed).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { hubDir } from './config.js';
import { HubError } from './errors.js';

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

/** Linux: the boot time (seconds) and clock ticks per second, to turn a /proc start tick into a date; null if unknown. */
export function linuxClock({ proc = '/proc', run = runText } = {}) {
  try {
    const btime = Number(/^btime\s+(\d+)/m.exec(fs.readFileSync(path.join(proc, 'stat'), 'utf8'))?.[1]);
    const hz = Number(run('getconf', ['CLK_TCK']).trim());
    return Number.isFinite(btime) && btime > 0 && Number.isInteger(hz) && hz > 0 ? { btime, hz } : null;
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

/** Records a job hub started. Returns the entry, or throws (the backstop scan still finds the job). */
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

/**
 * Every live job on this computer that holds an AI. Returns
 * { jobs: [{ agent, task, project, kind, pid, startedAt, registered, why }], problems: [text], allBusy: reason|null }.
 * Dead register entries are deleted.
 */
export function liveJobs({ settings = DEFAULT_JOBS, matchers = jobMatchers, dir = jobsDir(), list = listProcesses, state = processState, startOf = procStartOf, platform = process.platform, clock = linuxClock, now = new Date() } = {}) {
  const jobs = [];
  const problems = [];
  let allBusy = null;
  let procs = null;
  if (settings.countUnregistered) {
    try {
      procs = list();
    } catch (e) {
      allBusy = `couldn't list this computer's processes (${e.message}), so every AI counts as busy`;
      problems.push(allBusy);
    }
  }
  const registered = new Set();
  if (settings.countProcesses) {
    let names = [];
    try {
      names = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    } catch (e) {
      allBusy = allBusy || `couldn't read the job register ${dir} (${e.message}), so every AI counts as busy`;
      problems.push(allBusy);
    }
    for (const name of names) {
      const file = path.join(dir, name);
      const fromName = name.match(/^([a-z][a-z0-9-]*)-(\d+)\.json$/);
      let entry;
      try {
        entry = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!entry || typeof entry.agent !== 'string' || !Number.isInteger(entry.pid)) throw new Error('not a job entry');
      } catch (e) {
        const agent = fromName?.[1] || null;
        const why = `the job register file ${name} can't be read (${e.message})`;
        problems.push(agent ? `${agent} counts as busy: ${why}` : `${why}; every AI counts as busy`);
        if (agent) jobs.push({ agent, task: null, project: null, kind: null, pid: Number(fromName[2]), startedAt: null, registered: true, why });
        else allBusy = allBusy || why;
        continue;
      }
      // The job's own process, and (POSIX) any process left in its process group or session. The process
      // list, when there is one, is the truth (it leaves out finished processes still waiting to be cleared).
      const leader = procs ? (procs.some((p) => p.pid === entry.pid) ? 'alive' : 'dead') : state(entry.pid);
      const group = procs
        ? (procs.some((p) => p.pid !== entry.pid && (p.pgid === entry.pid || p.sid === entry.pid)) ? 'alive' : 'dead')
        : platform === 'win32' ? 'dead' : state(-entry.pid);
      let why = null;
      if (leader === 'dead' && group === 'dead') {
        try { fs.rmSync(file, { force: true }); } catch { /* another hub process may have removed it */ }
        continue;
      }
      if (leader === 'unknown' || (leader === 'dead' && group === 'unknown')) {
        why = `can't tell whether process ${entry.pid} is running`;
      } else if (leader === 'alive') {
        const nowStart = startOf(entry.pid);
        if (entry.procStart && nowStart && nowStart !== entry.procStart) {
          // The pid now belongs to another program: the job ended. Any leftover of it is found by the scan.
          try { fs.rmSync(file, { force: true }); } catch { /* fine */ }
          continue;
        }
        if (!entry.procStart || !nowStart) why = `the start time of process ${entry.pid} can't be read`;
      }
      registered.add(entry.pid);
      jobs.push({ agent: entry.agent, task: entry.task ?? null, project: entry.project ?? null, kind: entry.kind ?? null, pid: entry.pid, startedAt: entry.startedAt ?? null, registered: true, why });
      if (why) problems.push(`${entry.agent} counts as busy: ${why}`);
    }
  }
  if (procs) {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const matched = new Map(); // pid -> agent
    for (const p of procs) {
      const agent = matchJob(p, matchers);
      if (agent) matched.set(p.pid, agent);
    }
    // A match belongs to a registered job, or to an earlier match of the same AI, when that one is
    // its process group or session leader or one of its ancestors.
    const owner = (p, agent) => {
      for (const id of [p.pgid, p.sid]) if (id && id !== p.pid && (registered.has(id) || matched.get(id) === agent)) return id;
      const seen = new Set([p.pid]);
      for (let q = byPid.get(p.ppid); q && !seen.has(q.pid); q = byPid.get(q.ppid)) {
        seen.add(q.pid);
        if (registered.has(q.pid) || matched.get(q.pid) === agent) return q.pid;
      }
      return null;
    };
    let clockRead; // the clock is read at most once per scan, and only when needed
    const readClock = () => (clockRead === undefined ? (clockRead = typeof clock === 'function' ? clock() : clock) : clockRead);
    for (const [pid, agent] of matched) {
      if (registered.has(pid)) continue;
      const p = byPid.get(pid);
      if (owner(p, agent) !== null) continue;
      jobs.push({ agent, task: null, project: null, kind: null, pid, startedAt: startDate(p.start, { platform, clock: readClock }), registered: false,
        why: `unregistered ${agent} process ${pid}: ${p.argv.slice(0, 3).join(' ')}` });
    }
  }
  return { jobs, problems, allBusy, checkedAt: now };
}

/**
 * The jobs dispatch counts: the real register and process scan, or none (for tests whose jobs are
 * started by a fake spawn function and so are not real processes).
 */
export const REAL_JOBS = Object.freeze({
  scan: (settings) => liveJobs({ settings }),
  record: (entry) => recordJob(entry),
});
export const NO_JOBS = Object.freeze({
  scan: () => ({ jobs: [], problems: [], allBusy: null }),
  record: () => null,
});

const ago = (from, now) => {
  const t = from ? new Date(from).getTime() : NaN;
  if (!Number.isFinite(t)) return 'unknown time';
  const m = Math.max(0, Math.round((now.getTime() - t) / 60000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
};

/**
 * Lines for hub status: each live job on this computer, and AIs another computer is also running
 * (the count is per computer until AH-0177). tasks: open tasks; isLive(run) for other computers' leases.
 */
export function jobStatusLines(scan, tasks, { computer, now = new Date(), isLive = () => true } = {}) {
  const lines = [];
  for (const j of scan.jobs) {
    const t = j.task ? tasks.find((x) => x.id === j.task) : null;
    let state = '';
    if (!j.registered) state = ' (unregistered: not started by this hub, or left over from a job; it holds the AI until it ends)';
    else if (j.task && !t) state = ' (lingering: its task is closed)';
    else if (t && t.run?.pid !== j.pid) state = ` (lingering: its task moved on to ${t.phase})`;
    if (j.why && j.registered) state += ` (${j.why})`;
    lines.push(`  ${j.agent}: ${j.task || 'no task'}, process ${j.pid}, running ${ago(j.startedAt, now)}${state}`);
  }
  if (scan.allBusy) lines.push(`  every AI counts as busy: ${scan.allBusy}`);
  const busyHere = new Set(scan.jobs.map((j) => j.agent));
  for (const t of tasks) {
    if (t.run?.computer && t.run.computer !== computer && isLive(t.run)) {
      busyHere.add(t.run.agent);
      lines.push(`  ${t.run.agent} is also running on ${t.run.computer} (${t.id}). Each computer counts only its own jobs until AH-0177, so run the loop on one computer.`);
    }
  }
  return lines.length ? ['', 'Jobs on this computer (one per AI)', ...lines] : [];
}

/** hub doctor's "Jobs" checks. */
export function jobDoctorChecks(scan, settings) {
  const G = 'Jobs';
  const out = [];
  for (const key of Object.keys(DEFAULT_JOBS)) {
    if (settings[key] === false) out.push({ group: G, status: 'fix', label: `jobs.${key}`, detail: 'off, so an AI can get a second job while its first is still running (the one-job-per-AI rule)', fix: `set jobs.${key} to true in ~/.agent-hub/config.json` });
  }
  const counts = new Map();
  for (const j of scan.jobs) counts.set(j.agent, (counts.get(j.agent) || 0) + 1);
  for (const [agent, n] of counts) {
    if (n > 1) out.push({ group: G, status: 'fix', label: agent, detail: `${n} live jobs at once (processes ${scan.jobs.filter((j) => j.agent === agent).map((j) => j.pid).join(', ')}); there should never be more than one`, fix: 'report it as a hub bug, and stop the extra process if it is left over' });
  }
  for (const j of scan.jobs.filter((x) => !x.registered)) {
    out.push({ group: G, status: 'fix', label: `${j.agent} process ${j.pid}`, detail: `${j.why}; running ${ago(j.startedAt, scan.checkedAt || new Date())}; it holds ${j.agent} until it ends`, fix: `if it's left over from a finished job, stop it (kill ${j.pid}); hub never stops it itself` });
  }
  for (const p of scan.problems.filter((x) => !scan.jobs.some((j) => !j.registered && x.includes(`process ${j.pid}:`)))) {
    out.push({ group: G, status: 'fix', label: 'Check', detail: p, fix: 'fix the cause, or ask for help; until then hub starts no job for that AI' });
  }
  if (!out.length) out.push({ group: G, status: 'ok', label: 'Live jobs', detail: scan.jobs.length ? scan.jobs.map((j) => `${j.agent} (${j.task || 'no task'})`).join(', ') : 'none running' });
  return out;
}
