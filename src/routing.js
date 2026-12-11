import { normalizeUsage } from './usage.js';
import { usageWindowSettings } from './usage-windows.js';
import { taskKind } from './agent-kinds.js';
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

export function usageBlock(agent, routing, usage) {
  const reading = usage?.get(agent);
  if (!reading) return null;
  const max = routing?.maxUsedPercent;
  const reserve = routing?.reservePercent?.[agent];
  for (const { name, usedPercent } of reading.windows ?? [reading]) {
    if (percent(reserve) && reserve > 0 && usedPercent >= 100 - reserve) {
      return `${name} is ${usedPercent}% used, preserving a ${reserve}% reserve`;
    }
    if (percent(max) && usedPercent > max) return `${name} is ${usedPercent}% used, above the ${max}% threshold`;
  }
  return null;
}

// Preferences are explicit priorities. Headroom orders the remaining candidates.
export function rankAgents(agents, task, routing, usage, allowed) {
  // GH-350: a task in the triage step is triage work, whatever its title says.
  const kind = task.phase === 'triage' ? 'triage' : taskKind(task);
  const prefer = routing.prefer?.[kind] ?? (kind === 'triage' || kind === 'research' ? ['muse'] : routing.prefer?.default);
  const preferred = Array.isArray(prefer) ? prefer.filter((agent) => allowed(agent)) : [];
  const fallback = agents.filter((agent) => !preferred.includes(agent));
  const headroom = (agent) => usage?.get(agent)?.usedPercent ?? Infinity;
  fallback.sort((a, b) => headroom(a) - headroom(b));
  return [...new Set([...preferred, ...fallback])].map((agent) => ({
    agent,
    reason: preferred.includes(agent) ? `${kind} preference` : usage?.has(agent) ? 'available usage headroom' : 'fallback order',
  }));
}
