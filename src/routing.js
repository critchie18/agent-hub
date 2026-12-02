// The vendor is the tool provider, even when the tool can use other vendors' models.
const vendors = {
  claude: 'anthropic', codex: 'openai', chatgpt: 'openai',
  antigravity: 'google', grok: 'xai', 'grok-bot': 'xai', muse: 'meta',
};

export const differentVendor = (agent, author) =>
  Object.hasOwn(vendors, agent) && Object.hasOwn(vendors, author) && vendors[agent] !== vendors[author];

const kinds = [
  ['triage', /\b(triage|scan)\b/i],
  ['security', /\bsecurity\b/i],
  ['docs', /\b(docs|documentation)\b/i],
  ['installer', /\b(installer|shell)\b/i],
  ['refactor', /\brefactor\b/i],
  ['tests', /\btests?\b/i],
];

export function taskKind(task) {
  const kind = (typeof task.kind === 'string' && task.kind.toLowerCase()) || kinds.find(([, pattern]) => pattern.test(task.title))?.[0];
  if (kind === 'scan') return 'triage';
  if (kind === 'shell') return 'installer';
  return kind || 'default';
}

const percent = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
export const usesUsage = (routing) => percent(routing?.maxUsedPercent)
  || Object.values(routing?.reservePercent || {}).some((n) => percent(n) && n > 0);

export function routingUsage(rows, now) {
  const usage = new Map();
  for (const row of rows) {
    if (row.status !== 'ok') continue;
    const windows = row.windows.filter((window) => percent(window.usedPercent)
      && (!window.resetsAt || new Date(window.resetsAt) > now));
    const highest = windows.reduce((max, window) => !max || window.usedPercent > max.usedPercent ? window : max, null);
    if (highest) usage.set(row.agent, highest);
  }
  return usage;
}

export function usageBlock(agent, routing, usage) {
  const window = usage?.get(agent);
  if (!window) return null;
  const { name, usedPercent } = window;
  const max = routing?.maxUsedPercent;
  const reserve = routing?.reservePercent?.[agent];
  if (percent(reserve) && reserve > 0 && usedPercent >= 100 - reserve) {
    return `${name} is ${usedPercent}% used, preserving a ${reserve}% reserve`;
  }
  if (percent(max) && usedPercent > max) return `${name} is ${usedPercent}% used, above the ${max}% threshold`;
  return null;
}

// Preferences are explicit priorities. Headroom orders the remaining candidates.
export function rankAgents(agents, task, routing, usage, allowed) {
  const kind = taskKind(task);
  const prefer = routing.prefer?.[kind] ?? (kind === 'triage' ? ['muse'] : routing.prefer?.default);
  const preferred = Array.isArray(prefer) ? prefer.filter((agent) => allowed(agent)) : [];
  const fallback = agents.filter((agent) => !preferred.includes(agent));
  const headroom = (agent) => usage?.get(agent)?.usedPercent ?? Infinity;
  fallback.sort((a, b) => headroom(a) - headroom(b));
  return [...new Set([...preferred, ...fallback])].map((agent) => ({
    agent,
    reason: preferred.includes(agent) ? `${kind} preference` : usage?.has(agent) ? 'available usage headroom' : 'fallback order',
  }));
}
