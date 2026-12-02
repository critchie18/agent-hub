import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which, launch } from './doctor.js';
import { hubDir } from './config.js';
import { relTime } from './time.js';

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
 * - Grok Build: `grok usage --json`. It only works when Grok runs through its background service
 *   (the "daemon route"); otherwise Grok says to use /usage inside grok.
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

/** A clean percentage 0-100, or null. */
const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : null);
const date = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const d = typeof v === 'number' ? new Date(v) : new Date(String(v));
  return Number.isNaN(d.getTime()) || d.getTime() <= 0 ? null : d;
};
const fromSeconds = (s) => (typeof s === 'number' && s > 0 ? new Date(s * 1000) : null);

/** "5-hour", "weekly", "60-minute"... from a window length in minutes. */
export function windowName(mins) {
  if (!mins) return 'limit';
  if (mins === 10080) return 'weekly';
  if (mins === 1440) return 'daily';
  if (mins % 60 === 0) return `${mins / 60}-hour`;
  return `${mins}-minute`;
}

const ok = (fields) => ({ status: 'ok', ...fields });
const unavailable = (reason) => ({ status: 'unavailable', windows: [], reason });

/** Claude: what hub's status line saved (claude-usage.json). */
export function parseClaude(saved) {
  if (!saved || !saved.at) return unavailable("not known yet: hub saves it from Claude Code's status line the next time you use Claude Code");
  const windows = [];
  for (const [key, name] of [['five_hour', '5-hour'], ['seven_day', 'weekly']]) {
    const w = saved[key];
    if (w && pct(w.used_percentage) !== null) windows.push({ name, usedPercent: pct(w.used_percentage), resetsAt: fromSeconds(w.resets_at) });
  }
  if (!windows.length) return unavailable('Claude Code sent no usage numbers (they come only with a Claude Pro or Max sign-in)');
  return ok({ windows, asOf: date(saved.at) });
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
    plan = plan || b.planType || null;
    const prefix = b.limitName && b.limitId !== 'codex' ? `${b.limitName} ` : '';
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
  if (out?.status && out.status !== 'SUCCESS') return unavailable(`agy said: ${out.status}`);
  if (!Array.isArray(groups)) return unavailable("agy's answer had no quota groups");
  const windows = [];
  for (const g of groups) {
    const family = /^gemini/i.test(g.name || '') ? 'Gemini' : (g.name || '').replace(/ models?$/i, '');
    for (const b of g.buckets || []) {
      const reset = date(b.reset_time);
      const left = typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null;
      if (left === null || !reset) continue; // a model family that isn't in use
      const name = b.window === '5h' ? '5-hour' : b.window === 'weekly' ? 'weekly' : b.window || 'limit';
      windows.push({ name: `${family} ${name}`.trim(), usedPercent: pct(Math.round((1 - left) * 1000) / 10), resetsAt: reset });
    }
  }
  if (!windows.length) return unavailable('agy reported no quota in use yet');
  const order = (w) => (w.name.endsWith('5-hour') ? 0 : 1);
  windows.sort((a, b) => a.name.split(' ')[0].localeCompare(b.name.split(' ')[0]) || order(a) - order(b));
  return ok({ windows, asOf: now });
}

/** Muse Code: `muse usage --json` (schema 1). */
export function parseMuse(out) {
  const a = out?.allowance;
  if (!a) return unavailable(`Muse sent no usage numbers${out?.hint ? ` (${String(out.hint).replace(/[.\s]+$/, '')})` : out?.reason ? ` (${out.reason})` : ''}`);
  const windows = [];
  if (a.window && pct(a.window.usedPercent) !== null) windows.push({ name: a.window.windowDurationMins ? windowName(a.window.windowDurationMins) : '5-hour', usedPercent: pct(a.window.usedPercent), resetsAt: date(a.window.resetsAtMs) });
  if (a.weekly && pct(a.weekly.usedPercent) !== null) windows.push({ name: 'weekly', usedPercent: pct(a.weekly.usedPercent), resetsAt: date(a.weekly.resetsAtMs) });
  if (!windows.length) return unavailable('Muse reported no usage windows');
  return ok({ windows, asOf: date(a.asOfMs), plan: a.tier || null });
}

/**
 * Grok Build: `grok usage --json`. Its JSON isn't documented field by field, so read the usage
 * percentage and period end from the names Grok's billing uses, and say "not available" otherwise.
 */
export function parseGrok(out, now = new Date()) {
  const cfg = out?.config || out?.usage || out || {};
  const used = pct(cfg.creditUsagePercent ?? cfg.usagePercent ?? cfg.usedPercent ?? cfg.used_percentage);
  if (used === null) return unavailable("grok's answer had no usage percentage");
  const period = cfg.currentPeriod || {};
  const kind = String(period.type || '').toLowerCase();
  const name = kind.includes('weekly') ? 'weekly' : kind.includes('monthly') ? 'monthly' : kind.includes('daily') ? 'daily' : 'limit';
  return ok({ windows: [{ name, usedPercent: used, resetsAt: date(period.end ?? cfg.resetsAt ?? cfg.resets_at) }], asOf: now, plan: out?.subscription_tier || out?.subscriptionTier || null });
}

/** Runs a command and collects its output. Never rejects. */
export function runCommandOut(cmd, args, { timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const exe = which(cmd);
    if (!exe) return resolve({ missing: true, code: null, stdout: '', stderr: '' });
    const [file, fileArgs, extra] = launch(exe, args);
    let child;
    try {
      child = spawn(file, fileArgs, { ...extra, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
    } catch (e) {
      return resolve({ code: null, stdout: '', stderr: e.message });
    }
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, stdout: '', stderr: e.message }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, timedOut: signal === 'SIGTERM' && code === null, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/**
 * Asks `codex app-server` (JSON-RPC over stdio) for account/rateLimits/read, then stops it.
 * Resolves { result } or { error }. Never rejects.
 */
export function codexRateLimits({ timeout = TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const exe = which('codex');
    if (!exe) return resolve({ missing: true });
    const [file, fileArgs, extra] = launch(exe, ['app-server']);
    let child;
    try {
      child = spawn(file, fileArgs, { ...extra, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (e) {
      return resolve({ error: e.message });
    }
    let done = false;
    let buf = '';
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* already closed */ }
      child.kill();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ error: 'Codex took too long to answer' }), timeout);
    const send = (m) => { try { child.stdin.write(JSON.stringify(m) + '\n'); } catch { /* closed */ } };
    child.on('error', (e) => finish({ error: e.message }));
    child.on('close', () => finish({ error: 'Codex stopped before answering' }));
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 0) {
          if (m.error) return finish({ error: m.error.message || 'Codex refused to start' });
          send({ method: 'initialized', params: {} });
          send({ method: 'account/rateLimits/read', id: 1 });
        } else if (m.id === 1) {
          return finish(m.error ? { error: m.error.message || 'Codex refused' } : { result: m.result });
        }
      }
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agent_hub', title: 'Agent Hub', version: '1' } } });
  });
}

const firstLine = (s) => (String(s || '').trim().split('\n').map((l) => l.replace(/^error:\s*/i, '').trim()).find(Boolean) || '').replace(/[.\s]+$/, '');
const json = (s) => {
  try { return JSON.parse(String(s).trim()); } catch { return null; }
};

/** Turns a command's output into a usage reading with a parser; "not available" with the tool's own reason if it fails. */
function fromCli(name, r, parse) {
  if (r.missing) return unavailable(`${name} isn't installed on this computer`);
  if (r.timedOut) return unavailable(`${name} took too long to answer`);
  const data = json(r.stdout);
  if (r.code !== 0 || !data) return unavailable(`${name} said: ${firstLine(r.stderr) || firstLine(r.stdout) || `exit code ${r.code}`}`);
  return parse(data);
}

/** The default ways of reading each AI's usage. Tests swap these out. */
export const READERS = {
  claude: async ({ home = hubDir() } = {}) => {
    try {
      return parseClaude(JSON.parse(fs.readFileSync(path.join(home, 'claude-usage.json'), 'utf8')));
    } catch {
      return parseClaude(null);
    }
  },
  codex: async ({ now }) => {
    const r = await codexRateLimits();
    if (r.missing) return unavailable("codex isn't installed on this computer");
    if (r.error) return unavailable(`codex said: ${r.error}`);
    return parseCodex(r.result, now);
  },
  grok: async ({ now }) => {
    const r = await runCommandOut('grok', ['usage', '--json']);
    if (r.code === 0 && /managed by your team/i.test(r.stdout + r.stderr)) return unavailable('usage limits are managed by your team');
    return fromCli('grok', r, (d) => parseGrok(d, now));
  },
  antigravity: async ({ now }) => fromCli('agy', await runCommandOut('agy', ['usage', '--json']), (d) => parseAgy(d, now)),
  muse: async () => {
    const r = await runCommandOut('muse', ['usage', '--json']);
    // muse prints a JSON answer even when it has no numbers
    const data = json(r.stdout);
    if (data && 'allowance' in data) return parseMuse(data);
    return fromCli('muse', r, parseMuse);
  },
};

/** Reads every AI's usage at once (or only the names given). */
export async function readAllUsage({ now = new Date(), only = [], readers = READERS } = {}) {
  const list = only.length ? USAGE_AGENTS.filter((a) => only.includes(a.agent)) : USAGE_AGENTS;
  return Promise.all(list.map(async (a) => {
    let u;
    try {
      u = await readers[a.agent]({ now });
    } catch (e) {
      u = unavailable(`couldn't read it: ${e.message}`);
    }
    return { agent: a.agent, label: a.label, check: a.check, plan: null, asOf: null, reason: null, ...u };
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
      body = `${ws.join(' · ')}  (as of ${r.asOf ? relTime(r.asOf, now) : 'unknown'})`;
    } else {
      body = `not available: ${r.reason}. Check: ${r.check}`;
    }
    const extra = [r.plan ? `plan ${r.plan}` : null, r.hub ? hubState(r.hub, now) : null].filter(Boolean).join(', ');
    return `${r.label.padEnd(width)}${body}${extra ? `  [${extra}]` : ''}`;
  }).join('\n');
}

/** For --json: dates as ISO strings. */
export function usageJson(rows) {
  const iso = (d) => (d ? new Date(d).toISOString() : null);
  return rows.map((r) => ({
    agent: r.agent, label: r.label, status: r.status, plan: r.plan || null,
    windows: r.windows.map((w) => ({ name: w.name, usedPercent: w.usedPercent, resetsAt: iso(w.resetsAt) })),
    asOf: iso(r.asOf), reason: r.reason || null, check: r.status === 'ok' ? null : r.check,
    hub: r.hub ? { status: r.hub.status, until: iso(r.hub.until) } : null,
  }));
}
