import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { VENDOR_COMMAND } from './native-runner.js';
import { resolveProbe, probeInvocation } from './runas.js';
import { hubDir, readConfig } from './config.js';
import { relTime } from './time.js';
import { nextWeeklyReset, usageWindowSettings } from './usage-windows.js';

/**
 * hub usage: how much of each AI's usage limit is used, read from the AI's own supported
 * sources. Nothing here starts a model turn or spends usage, and no stored sign-in is read:
 *
 * - Claude Code: the numbers Claude Code gives hub's status line (rate_limits in its status line
 *   input, saved to claude-usage.json). https://code.claude.com/docs/en/statusline
 * - OpenAI Codex: `codex app-server`, method account/rateLimits/read.
 *   https://developers.openai.com/codex/app-server
 * - Google Antigravity: `agy usage --json` (agy 1.5.22+). https://antigravity.google/docs/cli/commands/usage/
 * - Meta Muse Code: `muse usage --json` (Muse Code 1.4.13+). https://dev.meta.ai/docs/muse-code/subscriptions
 * - Grok Build: `grok usage --json`, best effort. Grok's guide documents it for the "daemon route"
 *   only (through Grok's background service); on the default shell route Grok 1.0.98 says to use
 *   /usage inside grok, which is the verified way to see it. Its JSON fields aren't documented.
 *
 * The Antigravity and Muse JSON shapes are as observed from agy 1.5.22 and Muse Code 1.4.25.
 * Reasons shown to the user are fixed texts chosen here, never a tool's raw output, so an error
 * message can't carry a token or account ID into the terminal or an MCP answer.
 */

// check: where you can see it yourself when hub can't read it.
export const USAGE_AGENTS = [
  { agent: 'claude', label: 'Claude Code', check: '/usage in Claude Code, or https://claude.ai/settings/usage' },
  { agent: 'codex', label: 'OpenAI Codex', check: '/status in Codex, or https://chatgpt.com/codex/settings/usage' },
  { agent: 'grok', label: 'Grok Build', check: '/usage inside grok, or https://grok.com (Settings > Usage)' },
  { agent: 'antigravity', label: 'Antigravity', check: '/usage inside agy (https://antigravity.google/docs/cli/commands/usage/)' },
  { agent: 'muse', label: 'Muse Code', check: 'muse usage, or https://dev.meta.ai/docs/muse-code/subscriptions' },
];

const TIMEOUT_MS = 20000;
export const USAGE_TTL_MS = 15 * 60_000;

/** A clean percentage 0-100, or null. */
const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null);
const date = (v) => {
  if (!(v instanceof Date) && typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? null : d;
};
const fromSeconds = (s) => (typeof s === 'number' && s > 0 ? date(s * 1000) : null);

/** "5-hour", "weekly", "60-minute"... from a window length in minutes. */
export function windowName(mins) {
  if (!mins) return 'limit';
  if (mins === 10080) return 'weekly';
  if (mins === 1440) return 'daily';
  if (mins % 60 === 0) return `${mins / 60}-hour`;
  return `${mins}-minute`;
}

const ok = (fields) => ({ status: 'ok', observedAt: fields.asOf, ...fields });
const unavailable = (reason) => ({ status: 'unavailable', windows: [], reason });

const approvedLabel = (value, pattern) => typeof value === 'string' && pattern.test(value) ? value : null;
const CODEX_PLAN = /^(?:free|go|plus|pro|team|business|enterprise|edu)$/i;
const CODEX_MODEL = /^(?:gpt-\d{1,2}(?:\.\d{1,2}){0,2}(?: (?:pro|mini|nano|codex|spark)){0,3}|o[1-9](?: (?:mini|pro))?)$/i;
const MUSE_PLAN = /^Muse Code (?:Everyday|Plus|Pro|Team|Enterprise) Usage$/i;
const AGY_FAMILY = /^(Gemini|Claude(?: and GPT)?|GPT-OSS)(?: Models?)?$/i;

/** Claude: what hub's status line saved (claude-usage.json). */
export function parseClaude(saved) {
  if (!saved) return unavailable("not known yet: hub saves it from Claude Code's status line the next time you use Claude Code");
  const windows = [];
  for (const [key, name] of [['five_hour', '5-hour'], ['seven_day', 'weekly']]) {
    const w = saved[key];
    if (w && pct(w.used_percentage) !== null) windows.push({ name, usedPercent: pct(w.used_percentage), resetsAt: fromSeconds(w.resets_at) });
  }
  if (!windows.length) return unavailable('Claude Code sent no usage numbers (they come only with a Claude Pro or Max sign-in)');
  return ok({ windows, asOf: date(Object.hasOwn(saved, 'observedAt') ? saved.observedAt : saved.at) });
}

/** Codex: the result of app-server's account/rateLimits/read. */
export function parseCodex(result, now = new Date()) {
  if (!result) return unavailable('Codex sent no rate limits');
  const buckets = result.rateLimitsByLimitId && Object.keys(result.rateLimitsByLimitId).length
    ? Object.values(result.rateLimitsByLimitId)
    : [result.rateLimits].filter(Boolean);
  const windows = [];
  let plan = null;
  for (const b of buckets) {
    if (!b || typeof b !== 'object') continue;
    plan ||= approvedLabel(b.planType, CODEX_PLAN);
    const model = b.limitId !== 'codex' && approvedLabel(b.limitName, CODEX_MODEL);
    const prefix = model ? model + ' ' : '';
    for (const w of [b.primary, b.secondary]) {
      if (w && pct(w.usedPercent) !== null) windows.push({ name: prefix + windowName(w.windowDurationMins), usedPercent: pct(w.usedPercent), resetsAt: fromSeconds(w.resetsAt) });
    }
  }
  if (!windows.length) return unavailable('Codex reported no usage windows (an API-key sign-in has none)');
  return ok({ windows, asOf: now, plan });
}

/** Antigravity: `agy usage --json`. Quota is reported as remaining; families not in use reset at 1970 and are skipped. */
export function parseAgy(out, now = new Date()) {
  const groups = out?.command?.data?.groups;
  if (out?.status && out.status !== 'SUCCESS') return unavailable('agy reported a usage error');
  if (!Array.isArray(groups)) return unavailable("agy's answer had no quota groups");
  const windows = [];
  for (const g of groups) {
    if (!g || !Array.isArray(g.buckets)) continue;
    const family = typeof g.name === 'string' ? AGY_FAMILY.exec(g.name)?.[1] : null;
    for (const b of g.buckets) {
      if (!b || typeof b !== 'object') continue;
      const reset = date(b.reset_time);
      const left = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null;
      if (left === null || !reset) continue; // a model family that isn't in use
      const name = b.window === '5h' ? '5-hour' : approvedLabel(b.window, /^(?:weekly|daily|monthly)$/) || 'limit';
      windows.push({ name: family ? family + ' ' + name : name, usedPercent: pct(Math.round((1 - left) * 1000) / 10), resetsAt: reset });
    }
  }
  if (!windows.length) return unavailable('agy reported no quota in use yet');
  const order = (w) => (w.name.endsWith('5-hour') ? 0 : 1);
  windows.sort((a, b) => a.name.split(' ')[0].localeCompare(b.name.split(' ')[0]) || order(a) - order(b));
  return ok({ windows, asOf: now });
}

const MUSE_REASONS = {
  server_sent_no_usage: 'Muse sent no usage numbers (normal before your first use in a new window)',
  api_key: 'Muse is signed in with an API key, which has no subscription allowance',
  no_allowance: 'this Muse sign-in has no subscription allowance',
};

/** Muse Code: `muse usage --json` (schema 1, as observed). */
export function parseMuse(out) {
  const a = out?.allowance;
  const known = typeof out?.reason === 'string' && Object.hasOwn(MUSE_REASONS, out.reason);
  if (!a) return unavailable(known ? MUSE_REASONS[out.reason] : 'Muse sent no usage numbers');
  const windows = [];
  if (a.window && pct(a.window.usedPercent) !== null) windows.push({ name: a.window.windowDurationMins ? windowName(a.window.windowDurationMins) : '5-hour', usedPercent: pct(a.window.usedPercent), resetsAt: date(a.window.resetsAtMs) });
  if (a.weekly && pct(a.weekly.usedPercent) !== null) windows.push({ name: 'weekly', usedPercent: pct(a.weekly.usedPercent), resetsAt: date(a.weekly.resetsAtMs) });
  if (!windows.length) return unavailable('Muse reported no usage windows');
  return ok({ windows, asOf: date(a.asOfMs), plan: approvedLabel(a.tier, MUSE_PLAN) });
}

/**
 * Grok Build: `grok usage --json`. Its JSON isn't documented field by field, so read the usage
 * percentage and period end from the names Grok's billing uses, and say "not available" otherwise.
 */
function grokPlan(tier) {
  return typeof tier === 'string' && /^(premium( team)?|super|ultra|supergrok( heavy)?)$/i.test(tier)
    ? tier : null;
}

export function parseGrok(out, now = new Date()) {
  const cfg = out?.config || out?.usage || out || {};
  const used = pct(cfg.creditUsagePercent ?? cfg.usagePercent ?? cfg.usedPercent ?? cfg.used_percentage);
  if (used === null) return unavailable("grok's answer had no usage percentage");
  const period = cfg.currentPeriod || {};
  const kind = String(period.type || '').toLowerCase();
  const name = kind.includes('weekly') ? 'weekly' : kind.includes('monthly') ? 'monthly' : kind.includes('daily') ? 'daily' : 'limit';
  return ok({ windows: [{ name, usedPercent: used, resetsAt: date(period.end ?? cfg.resetsAt ?? cfg.resets_at) }], asOf: now, plan: grokPlan(out?.subscription_tier ?? out?.subscriptionTier) });
}

/**
 * Stops a command and anything it started. On Linux/macOS it runs in a process group of its own,
 * so this also stops what it left running after it exited. On Windows,
 * taskkill stops the tree while the launcher runs.
 */
export function killTree(child, platform = process.platform) {
  if (!child || !child.pid) return;
  if (platform === 'win32') {
    if (child.exitCode !== null) return;
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
    } catch {
      child.kill();
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // the group is already gone
  }
}

function startChild(cmd, args, stdio, { timeout, env, config, spawnFn, verify }) {
  const agent = Object.keys(VENDOR_COMMAND).find((key) => VENDOR_COMMAND[key] === cmd);
  if (!agent) return { missing: true };
  const descriptor = verify(agent, { env, config });
  if (!descriptor.ok) return { blocked: descriptor.reason };
  const call = probeInvocation(agent, descriptor, args, { env, config, timeoutMs: timeout });
  try {
    // Start a group on POSIX so deadlines can stop the command and any descendants.
    const child = spawnFn(call.executable, call.args, {
      ...call.options, windowsHide: true, detached: process.platform !== 'win32', stdio,
    });
    return { child };
  } catch {
    return { failed: true };
  }
}

/**
 * Runs a command and collects its output. Never rejects, and always settles by the deadline,
 * even if something it started keeps the output pipes open.
 */
export function runCommandOut(cmd, args, { timeout = TIMEOUT_MS, env = process.env, config = readConfig(),
  spawnFn = spawn, verify = resolveProbe } = {}) {
  return new Promise((resolve) => {
    const { child, missing, failed, blocked } = startChild(cmd, args, ['ignore', 'pipe', 'pipe'], { timeout, env, config, spawnFn, verify });
    if (blocked) return resolve({ blocked, code: null, stdout: '', stderr: '' });
    if (missing) return resolve({ missing: true, code: null, stdout: '', stderr: '' });
    if (failed) return resolve({ code: null, stdout: '', stderr: '' });
    const out = [];
    const err = [];
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ...r });
    };
    const timer = setTimeout(() => finish({ code: null, timedOut: true }), timeout);
    let captured = 0;
    const capture = (chunks) => (data) => {
      captured += data.length;
      if (captured > 4 * 1024 * 1024) return finish({ code: null });
      chunks.push(data);
    };
    child.stdout.on('data', capture(out));
    child.stderr.on('data', capture(err));
    child.on('error', () => finish({ code: null }));
    // Normally 'close' comes once the output is read to the end. If something the command left
    // running holds the pipes open, stop waiting shortly after the command itself has exited.
    child.on('close', (code) => finish({ code }));
    child.on('exit', (code) => {
      const grace = setTimeout(() => finish({ code }), 300);
      grace.unref?.();
    });
  });
}

/**
 * Asks `codex app-server` (JSON-RPC over stdio) for account/rateLimits/read, then stops it.
 * Resolves { result } or { error } (a fixed message). Never rejects; settles by the deadline.
 */
export function codexRateLimits({ timeout = TIMEOUT_MS, env = process.env, config = readConfig(),
  spawnFn = spawn, verify = resolveProbe } = {}) {
  return new Promise((resolve) => {
    const { child, missing, failed, blocked } = startChild('codex', ['app-server'], ['pipe', 'pipe', 'ignore'], { timeout, env, config, spawnFn, verify });
    if (blocked) return resolve({ blocked });
    if (missing) return resolve({ missing: true });
    if (failed) return resolve({ error: "Codex couldn't be started" });
    let done = false;
    let buf = '';
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child);
      child.stdin.destroy();
      child.stdout.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: 'Codex took too long to answer' }), timeout);
    const send = (m) => {
      if (done || !child.stdin.writable) return;
      child.stdin.write(JSON.stringify(m) + '\n', () => {});
    };
    child.stdin.on('error', () => finish({ error: 'Codex stopped before answering' }));
    child.on('error', () => finish({ error: "Codex couldn't be started" }));
    child.on('exit', () => {
      const grace = setTimeout(() => finish({ error: 'Codex stopped before answering' }), 300);
      grace.unref?.();
    });
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > 4 * 1024 * 1024) return finish({ error: 'Codex returned an oversized response' });
      let i;
      while (!done && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        if (m.id === 0) {
          if (m.error) return finish({ error: 'Codex refused the connection' });
          send({ method: 'initialized', params: {} });
          send({ method: 'account/rateLimits/read', id: 1 });
        } else if (m.id === 1) {
          if (m.error || !m.result || typeof m.result !== 'object') return finish({ error: "Codex couldn't read your rate limits (is it signed in with ChatGPT?)" });
          return finish({ result: m.result });
        }
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '1' } } });
  });
}

const json = (s) => {
  try { return JSON.parse(String(s).trim()); } catch { return null; }
};

/**
 * Known answers from the tools, mapped to fixed texts. Anything else gets a generic reason:
 * a tool's own output is never passed on, in case it carries a token or account ID.
 */
const KNOWN_ERRORS = [
  [/background service can't report usage/i, "Grok's background service is too old to report usage; update Grok"],
  [/not (signed|logged) in|sign in|log in|login required|unauthori[sz]ed/i, 'not signed in'],
  [/unknown (sub)?command|unexpected argument|unrecognized/i, 'this version has no usage command; update it'],
];
export function cliReason(name, r) {
  const text = `${r.stderr || ''}\n${r.stdout || ''}`;
  for (const [re, reason] of KNOWN_ERRORS) if (re.test(text)) return `${name}: ${reason}`;
  return `${name} couldn't report usage${r.code !== null && r.code !== undefined ? ` (exit code ${r.code})` : ''}`;
}

/** Turns a command's output into a usage reading with a parser; "not available" with a fixed reason if it fails. */
function fromCli(name, r, parse) {
  if (r.blocked) return unavailable(r.blocked);
  if (r.missing) return unavailable(`${name} isn't installed on this computer`);
  if (r.timedOut) return unavailable(`${name} took too long to answer`);
  const data = json(r.stdout);
  if (r.code !== 0 || !data || typeof data !== 'object') return unavailable(cliReason(name, r));
  return parse(data);
}

export function readClaudeSnapshot(home = hubDir()) {
  const file = path.join(home, 'claude-usage.json');
  const fd = fs.openSync(file, 'r');
  try {
    const saved = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
    if (!Object.hasOwn(saved, 'observedAt') && !Object.hasOwn(saved, 'at')) {
      saved.observedAt = fs.fstatSync(fd).mtime;
    }
    return saved;
  } finally {
    fs.closeSync(fd);
  }
}

function readGrokResult(result, observedAt) {
  const output = result.stdout + result.stderr;
  if (result.blocked || result.missing || result.timedOut) return fromCli('grok', result, parseGrok);
  if (/managed by your team/i.test(output)) return unavailable('usage limits are managed by your team');
  if (/can't show your plan's usage here|needs Grok's background service|background service.*(?:unavailable|not running)|unknown (?:sub)?command|unrecognized/i.test(output)) {
    return unavailable('Grok account usage unavailable on this CLI route');
  }
  if (result.code === 0 && !json(result.stdout)) return unavailable('Grok returned a malformed usage response');
  return fromCli('grok', result, (data) => parseGrok(data, observedAt));
}

/** The default ways of reading each AI's usage. Tests swap these out. */
export const READERS = {
  claude: async ({ home = hubDir() } = {}) => {
    try {
      return parseClaude(readClaudeSnapshot(home));
    } catch {
      return parseClaude(null);
    }
  },
  codex: async ({ clock, ...options }) => {
    const r = await codexRateLimits(options);
    if (r.blocked) return unavailable(r.blocked);
    if (r.missing) return unavailable("codex isn't installed on this computer");
    if (r.error) return unavailable(`codex: ${r.error}`);
    return parseCodex(r.result, clock());
  },
  grok: async ({ clock = () => new Date(), run = runCommandOut, ...options } = {}) => {
    const r = await run('grok', ['usage', '--json'], options);
    return readGrokResult(r, clock());
  },
  antigravity: async ({ clock, ...options }) => fromCli('agy', await runCommandOut('agy', ['usage', '--json'], options), (d) => parseAgy(d, clock())),
  muse: async ({ clock = () => new Date(), ...options } = {}) => {
    const r = await runCommandOut('muse', ['usage', '--json'], options);
    const observedAt = clock();
    // Muse prints a JSON answer even when it has no numbers.
    const data = json(r.stdout);
    const usage = data && typeof data === 'object' && 'allowance' in data
      ? parseMuse(data) : fromCli('muse', r, parseMuse);
    return usage.status === 'ok' ? { ...usage, observedAt } : usage;
  },
};

export function normalizeUsage(row, now, settings) {
  const observedAt = date(Object.hasOwn(row, 'observedAt') ? row.observedAt : row.asOf);
  const normalized = { ...row, observedAt, asOf: date(row.asOf) };
  if (row.status !== 'ok') return normalized;
  const age = now - observedAt;
  if (!observedAt || age < 0) return { ...normalized, ...unavailable('invalid or missing observation time') };
  if (age >= USAGE_TTL_MS) {
    const minutes = Math.floor(age / 60_000);
    const hours = Math.floor(minutes / 60);
    const duration = hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
    return { ...normalized, ...unavailable(`Usage unavailable (snapshot stale, age ${duration})`) };
  }
  const windows = row.windows.map((window) => ({
    ...window,
    resetsAt: date(window.resetsAt) ?? (/\bweekly$/i.test(window.name)
      ? nextWeeklyReset(settings?.weeklyReset, observedAt) : null),
  }));
  return { ...normalized, windows };
}

/** Reads every AI's usage at once (or only the names given). */
export async function readAllUsage({ now, clock = now ? () => now : () => new Date(), only = [], readers = READERS,
  config = readConfig(), env = process.env, verify, spawnFn } = {}) {
  const { settings } = usageWindowSettings(config);
  const list = only.length ? USAGE_AGENTS.filter((a) => only.includes(a.agent)) : USAGE_AGENTS;
  const rows = await Promise.all(list.map(async (a) => {
    let u;
    try {
      u = await readers[a.agent]({ now: now ?? clock(), clock, config, env, verify, spawnFn });
    } catch {
      u = unavailable("hub couldn't read it");
    }
    return { agent: a.agent, label: a.label, check: a.check, plan: null, asOf: null, reason: null, ...u };
  }));
  const checkedAt = clock();
  return rows.map((row) => ({
    ...normalizeUsage(row, checkedAt, settings[row.agent]),
    usageWindows: settings[row.agent],
  }));
}

function clock(d, now) {
  const sameDay = d.toDateString() === now.toDateString();
  const t = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return t;
  return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${t}`;
}

/** What `hub agents` says about an AI, in a few words. */
export function hubState(a, now = new Date()) {
  if (!a) return 'hub status unknown';
  if (a.status === 'out') return `OUT in hub${a.until ? ` until ${clock(new Date(a.until), now)}` : ''}`;
  if (a.status === 'never') return "hasn't used the hub yet";
  return 'available in hub';
}

/** One line per AI. */
export function formatUsage(rows, now = new Date()) {
  const width = Math.max(...rows.map((r) => r.label.length)) + 2;
  return rows.map((r) => {
    let body;
    if (r.status === 'ok') {
      const ws = r.windows.map((w) => {
        const past = w.resetsAt && w.resetsAt <= now;
        const reset = w.resetsAt ? (past ? ', has reset since' : `, resets ${clock(w.resetsAt, now)}`) : '';
        return `${w.name} ${Math.round(w.usedPercent)}% used${reset}`;
      });
      const timestamp = r.observedAt ?? r.asOf;
      body = `${ws.join(' · ')}  (as of ${timestamp ? relTime(timestamp, now) : 'unknown'})`;
    } else {
      body = r.reason?.startsWith('Usage unavailable (snapshot stale, age ')
        ? r.reason : `not available: ${r.reason}. Check: ${r.check}`;
    }
    const extra = [r.plan ? `plan ${r.plan}` : null, r.hub ? hubState(r.hub, now) : null].filter(Boolean).join(', ');
    return `${r.label.padEnd(width)}${body}${extra ? `  [${extra}]` : ''}`;
  }).join('\n');
}

/** For --json: dates as ISO strings. */
export function usageJson(rows) {
  const iso = (d) => date(d)?.toISOString() ?? null;
  return rows.map((r) => ({
    agent: r.agent, label: r.label, status: r.status, plan: r.plan || null,
    windows: r.windows.map((w) => ({ name: w.name, usedPercent: w.usedPercent, resetsAt: iso(w.resetsAt) })),
    asOf: iso(r.asOf), observedAt: iso(r.observedAt), usageWindows: r.usageWindows ?? null, reason: r.reason || null, check: r.status === 'ok' ? null : r.check,
    hub: r.hub ? { status: r.hub.status, until: iso(r.hub.until) } : null,
  }));
}
