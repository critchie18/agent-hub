import { normalizeUsage } from './usage.js';
import { usageWindowSettings } from './usage-windows.js';
import { taskKind } from './agent-kinds.js';
import { DEFAULT_ROLES, jobStep, primaryFor } from './roles.js';
import { ALLOWANCES, whenOutModel } from './models.js';
export { KNOWN_VENDORS, vendorOf, differentVendor } from './workflow.js';

export { taskKind };

const percent = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
export const usesUsage = (routing) => percent(routing?.maxUsedPercent)
  || Object.values(routing?.reservePercent || {}).some((n) => percent(n) && n > 0);

export function routingUsage(rows, now, config) {
  const usage = new Map();
  const { settings } = usageWindowSettings(config);
  for (const row of rows) {
    const reading = normalizeUsage(row, now, settings[row.agent]);
    if (reading.status !== 'ok') continue;
    const windows = reading.windows.filter((window) => percent(window.usedPercent)
      && (!window.resetsAt || window.resetsAt > now));
    windows.sort((a, b) => b.usedPercent - a.usedPercent);
    if (windows.length) usage.set(row.agent, { ...windows[0], windows });
  }
  return usage;
}

// AH-0159 uses top-level defaults with a partial override on each AI.
// routing.reservePercent and maxUsedPercent remain independent restrictions.
export function usageThresholds(agent, config) {
  let review = 80;
  let remove = 90;
  for (const [scope, settings] of [['global', config], [`agents.${agent}`, config?.agents?.[agent]]]) {
    if (settings?.reviewOnlyAtPercent !== undefined) review = settings.reviewOnlyAtPercent;
    if (settings?.removeAtPercent !== undefined) remove = settings.removeAtPercent;
    if (!percent(review) || !percent(remove) || review >= remove) {
      return { error: `${scope} requires 0 <= reviewOnlyAtPercent < removeAtPercent <= 100` };
    }
  }
  return { review, remove };
}

export function usageBlock(agent, routing, usage, type, config) {
  const thresholds = type && usageThresholds(agent, config);
  if (thresholds?.error) return thresholds.error;
  const reading = usage?.get(agent);
  if (!reading) return null;
  const max = routing?.maxUsedPercent;
  const reserve = routing?.reservePercent?.[agent];
  for (const { name, usedPercent } of reading.windows ?? [reading]) {
    if (percent(reserve) && reserve > 0 && usedPercent >= 100 - reserve) {
      return `${name} is ${usedPercent}% used, preserving a ${reserve}% reserve`;
    }
    if (percent(max) && usedPercent > max) return `${name} is ${usedPercent}% used, above the ${max}% threshold`;
    if (type) {
      const { review, remove } = thresholds;
      if (usedPercent >= remove) return `${name} is ${usedPercent}% used, removal threshold ${remove}%`;
      if (type !== 'review' && usedPercent >= review) return `${name} is ${usedPercent}% used, review only at ${review}%`;
    }
  }
  return null;
}

/** The usage windows of one allowance ("Gemini 5-hour", ...), most used first, as a routing reading. */
function allowanceReading(reading, allowance) {
  const windows = (reading?.windows || []).filter((w) => String(w.name || '').startsWith(`${allowance.usage} `))
    .sort((a, b) => b.usedPercent - a.usedPercent);
  return windows.length ? { ...windows[0], windows } : null;
}

/**
 * An AI whose plan has separate allowances (Antigravity: Gemini models, and the Claude models its plan
 * includes) is routed by the allowance its next job uses. Its first allowance while that has room;
 * with models.perAi.<ai>.whenOut set, the second one while the first is used up (Casey, 2026-12-11).
 * An allowance is used up when the hub saw a job hit its limit (allowanceOut, until its reset) or its
 * usage is past routing.maxUsedPercent or the AI's reserve.
 *
 * Returns the usage each AI is ranked and blocked by, the AIs out of usage (the given ones, plus any
 * whose usable allowances are all held), and second: AI -> { model, allowance, vendor } for the AIs
 * whose next job runs on the whenOut model.
 */
export function applyAllowances({ usage, out, routing, config, allowanceOut = new Map(), now = new Date() }) {
  const nextUsage = new Map(usage || []);
  const nextOut = new Set(out || []);
  const second = new Map();
  for (const [agent, list] of Object.entries(ALLOWANCES)) {
    if (nextOut.has(agent)) continue;
    const reading = usage?.get(agent);
    const held = (a) => {
      const until = allowanceOut.get(agent)?.[a.id];
      return until && until > now ? until : null;
    };
    const block = (a) => (held(a) ? `its ${a.label} allowance is used up until ${held(a).toISOString()}` : usageBlock(agent, routing, new Map([[agent, allowanceReading(reading, a) || { windows: [] }]])));
    const [first] = list;
    const alt = whenOutModel(agent, config);
    const altAllowance = alt ? list.find((a) => a.id === alt.allowance) : null;
    if (!block(first)) {
      // Its other allowances don't hold back jobs that run on the first one.
      const own = allowanceReading(reading, first);
      if (own) nextUsage.set(agent, own); else nextUsage.delete(agent);
      continue;
    }
    if (altAllowance && !block(altAllowance)) {
      // An allowance not used yet has no windows: nothing of it is used.
      nextUsage.set(agent, allowanceReading(reading, altAllowance) || { name: `${altAllowance.usage} allowance`, usedPercent: 0, windows: [] });
      second.set(agent, { ...alt, reason: block(first) });
      continue;
    }
    // Every allowance it may use is used up. Its usage reading shows why; a hold the reading may not
    // show yet (a job just hit the limit) marks it out.
    if (held(first) || (altAllowance && held(altAllowance))) nextOut.add(agent);
  }
  return { usage: nextUsage, out: nextOut, second };
}

/**
 * Orders the AIs that could take a job. GH-351: AIs with the job's step as a primary role
 * (roles.primary) come first, the one with the most usage left first among them; then any
 * routing.prefer list in a computer's config.json; then the rest, most usage left first.
 * Each entry says why it is where it is, and primary: true marks a first-choice AI.
 */
export function rankAgents(agents, task, routing, usage, allowed, { primary = DEFAULT_ROLES, type = 'work' } = {}) {
  const step = jobStep(task, type);
  const headroom = (agent) => usage?.get(agent)?.usedPercent ?? Infinity;
  const byHeadroom = (list) => list.map((agent, i) => [agent, i]).sort((a, b) => (headroom(a[0]) - headroom(b[0])) || (a[1] - b[1])).map(([a]) => a);
  const pool = [...new Set(agents.filter(Boolean))];
  const roleAgents = byHeadroom(primaryFor(step, primary).filter((agent) => allowed(agent)));
  // Topic preferences from before roles (routing.prefer) are still read, after the roles.
  const kind = task.phase === 'triage' ? 'triage' : taskKind(task);
  const prefer = routing?.prefer?.[kind] ?? routing?.prefer?.default;
  const preferred = Array.isArray(prefer) ? prefer.filter((agent) => allowed(agent) && !roleAgents.includes(agent)) : [];
  const rest = byHeadroom(pool.filter((agent) => !roleAgents.includes(agent) && !preferred.includes(agent)));
  return [...new Set([...roleAgents, ...preferred, ...rest])].map((agent) => ({
    agent,
    primary: roleAgents.includes(agent),
    reason: roleAgents.includes(agent) ? `primary role: ${step}`
      : preferred.includes(agent) ? `${kind} preference` : usage?.has(agent) ? 'available usage headroom' : 'fallback order',
  }));
}
