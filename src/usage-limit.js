import fs from 'node:fs';

/**
 * Usage limits are pauses, not failures. When a background job ends because its AI ran out of plan
 * usage, the job's log ends with the AI's own limit message. Dispatch reads the end of that log
 * before it counts the job as a failure: on a limit, the AI is marked out until its limit resets and
 * the task goes back in the queue for another AI, with no failed run counted (so it is never parked
 * for it). The hub never retries around a limit: it waits for the reset or uses a different AI.
 *
 * Only the last part of the log is read, so a model that merely talks about limits earlier in its
 * run doesn't trip it. A false match costs one AI a short pause, never a parked task.
 */

/** How much of the end of a job's log is checked. Limit messages are the last thing an AI prints. */
export const LOG_TAIL_BYTES = 4096;
/** How long an AI stays out when its message gives no reset time and its usage can't be read. */
export const DEFAULT_HOLD_MINUTES = 60;
/** The longest hold read from a message: a week and a day covers every plan's weekly window. */
const MAX_HOLD_MS = 8 * 24 * 60 * 60_000;

/**
 * Limit messages from each AI's own CLI. Codex and Claude say "You've hit your (usage) limit";
 * Claude also prints "5-hour limit reached" and "usage limit reached|<epoch>"; Antigravity reports
 * Google's RESOURCE_EXHAUSTED or "exhausted your capacity/quota"; Grok and Muse report a
 * plan or rate limit. Ordinary failures (sign-in, network, crashes) don't match.
 */
const LIMIT_PATTERNS = [
  /\byou'?ve (?:hit|reached) your (?:usage |rate |weekly |daily |plan )?limit/i,
  /\b(?:usage|plan|weekly|daily|session|5-hour|five-hour) limit (?:reached|exceeded|hit)\b/i,
  /\breached (?:your|the) (?:usage|plan|weekly|daily|5-hour|five-hour) limit/i,
  /\bRESOURCE_EXHAUSTED\b/,
  /\bexhausted your (?:capacity|quota|usage)/i,
  /\b(?:quota|usage) (?:exceeded|exhausted|reached)\b/i,
  /\brate limit (?:exceeded|reached)\b/i,
  /\b429\b[^\n]{0,80}\b(?:too many requests|quota|rate limit|usage limit)/i,
];

/**
 * Limits that aren't the AI's own plan: GitHub's API rate limit (gh in a job) and the hub's own
 * database quota (Firestore reports RESOURCE_EXHAUSTED as gRPC code 8). These end a job too, but the
 * AI still has usage, so they stay ordinary failures.
 */
const NOT_AI_LIMIT = /github|\bgh\b|firestore|\b8 RESOURCE_EXHAUSTED\b|\bhub(?: [a-z-]+)?:/i;

/** How many closing lines of a job's output may hold its limit message (the message, its reset line, a stack line or two). */
const TERMINAL_LINES = 5;
/** A line that reports some other failure. One after the limit message means the job ended for that reason. */
const OTHER_ERROR = /\b(?:\w*Error|Exception|Traceback|fatal|panic(?:ked)?|failed|ENOENT|EACCES|segmentation fault)\b/i;

/** The end of a job's log, or '' when there is none on this computer. */
export function readLogTail(file, bytes = LOG_TAIL_BYTES) {
  if (!file) return '';
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, bytes);
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, size - length);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

function unitMs(word) {
  const w = word.toLowerCase();
  if (w.startsWith('d')) return UNIT_MS.d;
  if (w.startsWith('h')) return UNIT_MS.h;
  if (w.startsWith('s')) return UNIT_MS.s;
  return UNIT_MS.m; // m, min, mins, minute(s)
}

/** "2 hours 5 minutes", "85h 38m", "2h30m", "60s" -> milliseconds, or null. */
function durationMs(text) {
  const parts = [...String(text).matchAll(/(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/gi)];
  if (!parts.length) return null;
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * unitMs(unit), 0);
}

/** "3pm", "3:05 PM", "15:05" on the day of `now` (or the next day if that has passed), or null. */
function clockTime(text, now) {
  const m = String(text).match(/^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!m || (!m[2] && !m[3])) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2] || 0);
  if (m[3]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return null;
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at;
}

/** A full date such as "May 15th, 2026 4:20 PM" or an ISO time, or null. */
function dateTime(text) {
  const cleaned = String(text).replace(/(\d)(st|nd|rd|th)\b/gi, '$1').replace(/[.)\]]+\s*$/, '').trim();
  if (!/\d{4}|\d{1,2}[/-]\d{1,2}/.test(cleaned)) return null;
  const t = Date.parse(cleaned);
  return Number.isNaN(t) ? null : new Date(t);
}

/** When the limit lifts, from the message's own words, or null when it doesn't say. */
export function resetFromMessage(text, now = new Date()) {
  const s = String(text);
  const epoch = s.match(/limit reached\|(\d{10})\b/i);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const relative = s.match(/\b(?:try again|retry|resets?|reset after|available again|back) (?:in|after)\s+([^\n.;,]{1,60})/i);
  if (relative) {
    const ms = durationMs(relative[1]);
    if (ms) return new Date(now.getTime() + ms);
  }
  const absolute = s.match(/\b(?:try again|retry|resets?|available again|back) (?:at|on)?\s*([^\n;]{1,60})/i);
  if (absolute) {
    const at = dateTime(absolute[1]) || clockTime(absolute[1], now);
    if (at) return at;
  }
  return null;
}

/**
 * Whether a job's output ends with its AI's usage-limit message: { message, until } or null.
 * `until` is when the message says the limit lifts (null when it doesn't say, or the time is not
 * in the next 8 days).
 */
export function detectUsageLimit(text, now = new Date()) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Only the job's closing lines count, and only if no other error comes after the limit message:
  // a job that mentions limits and then crashes for another reason is an ordinary failure.
  const first = Math.max(0, lines.length - TERMINAL_LINES);
  for (let i = lines.length - 1; i >= first; i -= 1) {
    const isLimit = !NOT_AI_LIMIT.test(lines[i]) && LIMIT_PATTERNS.some((re) => re.test(lines[i]));
    if (!isLimit) {
      if (OTHER_ERROR.test(lines[i])) return null;
      continue;
    }
    // The reset time can be on the same line or the next one or two.
    const near = lines.slice(i, i + 3).join('\n');
    const at = resetFromMessage(near, now);
    const until = at && at > now && at.getTime() - now.getTime() <= MAX_HOLD_MS ? at : null;
    return { message: lines[i].slice(0, 200), until };
  }
  return null;
}

/**
 * The latest reset among this AI's windows that its own usage reading shows as used up, or null.
 * `rows` come from readAllUsage. A reading that isn't available never counts.
 */
export function resetFromUsage(rows, agent, now = new Date(), only = () => true) {
  const row = (rows || []).find((r) => r?.agent === agent);
  if (!row || row.reason || !Array.isArray(row.windows)) return null;
  const resets = row.windows
    .filter((w) => only(w) && Number(w.usedPercent) >= 100 && w.resetsAt)
    .map((w) => new Date(w.resetsAt))
    .filter((d) => !Number.isNaN(d.getTime()) && d > now && d.getTime() - now.getTime() <= MAX_HOLD_MS);
  if (!resets.length) return null;
  return new Date(Math.max(...resets.map((d) => d.getTime())));
}

/**
 * When an AI that hit its limit can be used again: the message's own reset time, else its usage
 * reading's, else DEFAULT_HOLD_MINUTES from now. Reading usage spends no AI usage. With `allowance`
 * (one of the AI's separate allowances, src/models.js ALLOWANCES), only that allowance's windows count.
 */
export async function limitHoldUntil(limit, agent, { now = new Date(), readUsage = null, allowance = null } = {}) {
  if (limit.until) return { until: limit.until, source: 'message' };
  if (readUsage) {
    try {
      const only = allowance ? (w) => String(w.name || '').startsWith(`${allowance.usage} `) : undefined;
      const at = resetFromUsage(await readUsage({ now, only: [agent] }), agent, now, only);
      if (at) return { until: at, source: 'usage' };
    } catch {
      // No reading: fall through to the default hold.
    }
  }
  return { until: new Date(now.getTime() + DEFAULT_HOLD_MINUTES * 60_000), source: 'default' };
}
