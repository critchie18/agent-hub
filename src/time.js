import { HubError } from './errors.js';

/** Firestore Timestamp | Date | null -> Date | null */
export function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof v.toDate === 'function') return v.toDate();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

const UNIT_MS = { m: 60e3, h: 3600e3, d: 86400e3 };

/**
 * Turns "2h", "90m", "3d", "3pm", "15:30", "tomorrow 9am" or an ISO date
 * into a Date in the future (relative to `now`).
 */
export function parseUntil(input, now = new Date()) {
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) throw new HubError('Missing time. Examples: --until 3pm, --until 2h, --until "tomorrow 9am".');

  const rel = raw.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/);
  if (rel) {
    const unit = rel[2][0];
    return new Date(now.getTime() + Number(rel[1]) * UNIT_MS[unit]);
  }

  let rest = raw;
  let dayOffset = 0;
  if (rest.startsWith('tomorrow')) {
    dayOffset = 1;
    rest = rest.slice('tomorrow'.length).trim() || '12am';
  } else if (rest.startsWith('today')) {
    rest = rest.slice('today'.length).trim();
  }

  const clock = rest.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = Number(clock[2] || 0);
    const ampm = clock[3];
    if (minute > 59 || hour > 23 || (ampm && (hour < 1 || hour > 12))) {
      throw new HubError(`"${input}" isn't a valid time.`);
    }
    if (ampm === 'pm' && hour !== 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    const d = new Date(now);
    d.setHours(hour, minute, 0, 0);
    d.setDate(d.getDate() + dayOffset);
    if (dayOffset === 0 && d <= now) d.setDate(d.getDate() + 1);
    return d;
  }

  const parsed = new Date(String(input).trim());
  if (!Number.isNaN(parsed.getTime())) return parsed;
  throw new HubError(`I don't understand the time "${input}". Examples: 3pm, 15:30, 2h, 90m, "tomorrow 9am", 2026-12-01T09:00.`);
}

/** "5m ago", "in 2h 10m", "just now" */
export function relTime(date, now = new Date()) {
  const d = toDate(date);
  if (!d) return 'never';
  const diff = d.getTime() - now.getTime();
  const abs = Math.abs(diff);
  if (abs < 60e3) return 'just now';
  const mins = Math.round(abs / 60e3);
  let text;
  if (mins < 60) text = `${mins}m`;
  else if (mins < 48 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    text = m ? `${h}h ${m}m` : `${h}h`;
  } else text = `${Math.round(mins / 1440)}d`;
  return diff < 0 ? `${text} ago` : `in ${text}`;
}
