const defaults = {
  claude: ['Anthropic', 'Pro', { day: 'Friday', time: '06:00', timezone: 'America/Chicago' }, true],
  codex: ['OpenAI', 'ChatGPT Plus'],
  antigravity: ['Google', 'Google AI Pro'],
  grok: ['xAI', 'Premium Team (tier options Premium, Super, Ultra)'],
  muse: ['Meta', 'Muse Code Everyday Usage'],
};

const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const fields = ['vendor', 'plan', 'weeklyReset', 'fiveHourWindow'];
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && Boolean(value.trim());

function zonedClock(timezone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23',
  });
}

function validSchedule(value) {
  if (!record(value) || !text(value.day) || !weekdays.includes(value.day.toLowerCase())
    || typeof value.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
    || !text(value.timezone) || /^[+-]/.test(value.timezone)) return false;
  try {
    zonedClock(value.timezone);
    return true;
  } catch {
    return false;
  }
}

export function usageWindowSettings(config) {
  const overrides = config?.usageWindows;
  const errors = [];
  const settings = {};
  if (overrides !== undefined && !record(overrides)) errors.push('usageWindows must be an object');
  for (const agent of Object.keys(record(overrides) ? overrides : {})) {
    if (!Object.hasOwn(defaults, agent)) errors.push(`usageWindows.${agent} is not a supported agent`);
  }
  for (const [agent, [vendor, plan, weeklyReset = null, fiveHourWindow = null]] of Object.entries(defaults)) {
    const entry = Object.hasOwn(overrides || {}, agent) ? overrides[agent] : undefined;
    if (entry !== undefined && !record(entry)) errors.push(`usageWindows.${agent} must be an object`);
    const resolved = { vendor, plan, weeklyReset, fiveHourWindow };
    for (const field of fields) {
      if (!record(entry) || !Object.hasOwn(entry, field)) continue;
      const value = entry[field];
      const valid = value === null || (field === 'weeklyReset' ? validSchedule(value)
        : field === 'fiveHourWindow' ? typeof value === 'boolean' : text(value));
      if (!valid) errors.push(`Invalid usageWindows.${agent}.${field}`);
      resolved[field] = valid ? value : null;
    }
    settings[agent] = resolved;
  }
  return { settings, errors };
}

export function formatUsageWindows({ vendor, plan, weeklyReset, fiveHourWindow }) {
  const weekly = weeklyReset ? `${weeklyReset.day} ${weeklyReset.time} ${weeklyReset.timezone}` : 'unknown';
  const fiveHour = fiveHourWindow === null ? 'unknown' : fiveHourWindow ? 'yes (reset from live usage)' : 'no';
  return `${vendor ?? 'unknown'} | ${plan ?? 'unknown'} | weekly reset ${weekly} | 5-hour window ${fiveHour}`;
}

export const USAGE_WINDOWS_LABEL = 'Configured usage windows (workspace plans as of 2026-12-03)';

function localTime(formatter, instant) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

const DAY_MS = 86400_000;

export function nextWeeklyReset(schedule, observedAt) {
  if (!validSchedule(schedule)) return null;
  const formatter = zonedClock(schedule.timezone);
  const local = new Date(localTime(formatter, observedAt));
  const weekday = weekdays.indexOf(schedule.day.toLowerCase());
  const days = (weekday - local.getUTCDay() + 7) % 7;
  const [hour, minute] = schedule.time.split(':').map(Number);
  const first = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + days, hour, minute);
  for (const wall of [first, first + 7 * DAY_MS]) {
    // Check offsets on both sides of a transition. Use the earlier instant for a repeated time,
    // and move forward by the offset change when the requested wall time does not exist.
    const offsets = [-DAY_MS, DAY_MS].map((delta) => localTime(formatter, wall + delta) - (wall + delta));
    const instants = offsets.map((offset) => wall - offset)
      .filter((instant) => localTime(formatter, instant) >= wall)
      .sort((a, b) => a - b);
    if (instants[0] > observedAt) return new Date(instants[0]);
  }
  return null;
}
