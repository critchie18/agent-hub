import { HubError } from './errors.js';
import { RUNNER_ORDER } from './signin-guard.js';

/**
 * AH-0191: which kinds of job each AI may take (agents.<ai>.kinds in ~/.agent-hub/config.json).
 * The hub never starts, gives or accepts a job of another kind from that AI: dispatch, hub start and
 * hub claim, hub ask, hub task reviewers and hub task review all check it. Defaults: every AI takes
 * every kind, except Muse Code, which does issue triage and research only. Widening an AI's kinds
 * is for a person at an interactive terminal (hub config set agents.<ai>.kinds ...).
 *
 * The kinds of job:
 *   triage   - the triage step, or a triage task (kind triage) in the planning phase
 *   research - a research task (kind research) in the planning phase
 *   work     - any other phase's work: planning, spec, design, dev, test, runbook, deploy
 *   rework   - work sent back to its author by a review
 *   review   - reviewing another AI's work
 */
export const JOB_KINDS = Object.freeze(['triage', 'research', 'work', 'rework', 'review']);
export const DEFAULT_AGENT_KINDS = Object.freeze(Object.fromEntries(RUNNER_ORDER.map((agent) => [
  agent, Object.freeze(agent === 'muse' ? ['triage', 'research'] : [...JOB_KINDS]),
])));

const kinds = [
  ['triage', /\b(triage|scan)\b/i],
  ['research', /\bresearch\b/i],
  ['security', /\bsecurity\b/i],
  ['docs', /\b(docs|documentation)\b/i],
  ['installer', /\b(installer|shell)\b/i],
  ['refactor', /\brefactor\b/i],
  ['tests', /\btests?\b/i],
];

/** What a task is about (for routing preferences and job kinds): its kind, else its title's first keyword. */
export function taskKind(task) {
  const kind = (typeof task.kind === 'string' && task.kind.toLowerCase()) || kinds.find(([, pattern]) => pattern.test(task.title || ''))?.[0];
  if (kind === 'scan') return 'triage';
  if (kind === 'shell') return 'installer';
  return kind || 'default';
}

/**
 * The kind of job (one of JOB_KINDS) that working on `task` is. jobType is the dispatch job's type:
 * 'review', 'rework' or 'work'. Triage and research count only in the planning phase: a task in any
 * other phase has code, a runbook or a deploy as its work.
 */
export function jobKindOf(task, jobType = 'work') {
  if (jobType === 'review') return 'review';
  const phase = task.phase || (task.status === 'done' ? 'done' : 'dev');
  // GH-350: the triage step is triage work, also when it's sent back to be redone.
  if (phase === 'triage') return 'triage';
  const k = task.kind;
  if ((k === 'triage' || k === 'research') && phase === 'planning') return k;
  return jobType === 'rework' ? 'rework' : 'work';
}

/** The list in agents.<ai>.kinds, checked. Throws a HubError when it isn't a list of JOB_KINDS. */
export function parseKinds(key, raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('[')) {
      try { list = JSON.parse(s); } catch (e) { throw new HubError(`${key} must be a JSON array or a comma-separated list (${e.message}).`); }
    } else {
      list = s ? s.split(',').map((x) => x.trim()) : [];
    }
  }
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x.trim())) {
    throw new HubError(`${key} must be a list of job kinds (${JOB_KINDS.join(', ')}), not ${JSON.stringify(raw)}.`);
  }
  const out = [...new Set(list.map((x) => x.trim().toLowerCase()))];
  const bad = out.filter((x) => !JOB_KINDS.includes(x));
  if (bad.length) throw new HubError(`${key}: unknown job kind ${bad.map((x) => `"${x}"`).join(', ')} (kinds: ${JOB_KINDS.join(', ')}).`);
  // Sorted in JOB_KINDS order so the saved value reads the same however it was typed.
  return JOB_KINDS.filter((x) => out.includes(x));
}

/**
 * Every runnable AI's job kinds: { kinds: { ai: [...] }, sources: { ai: 'default'|'custom' }, diagnostics }.
 * An invalid value uses the default (for Muse that is the narrow default), never "everything".
 */
export function agentKindsSettings(config) {
  const kindsByAgent = {};
  const sources = {};
  const diagnostics = [];
  const agents = config && typeof config === 'object' && !Array.isArray(config) ? config.agents : undefined;
  for (const agent of RUNNER_ORDER) {
    kindsByAgent[agent] = [...DEFAULT_AGENT_KINDS[agent]];
    sources[agent] = 'default';
    const entry = agents && typeof agents === 'object' && !Array.isArray(agents) ? agents[agent] : undefined;
    const raw = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry.kinds : undefined;
    if (raw === undefined || raw === null) continue;
    const key = `agents.${agent}.kinds`;
    try {
      kindsByAgent[agent] = parseKinds(key, raw);
      sources[agent] = 'custom';
    } catch (e) {
      diagnostics.push({ path: key, key, agent, message: `${e.message} Using the default (${DEFAULT_AGENT_KINDS[agent].join(', ')}).`, fix: `hub config unset ${key}` });
    }
  }
  return { kinds: kindsByAgent, sources, diagnostics };
}

/**
 * Why `agent` may not take a job of kind `jobKind`, or null if it may. Only runnable AIs have a
 * setting; other names (grok-bot, chatgpt, a person) aren't limited by it. kindsByAgent is
 * agentKindsSettings(config).kinds.
 */
export function kindRefusal(agent, jobKind, kindsByAgent) {
  if (!agent || !Object.hasOwn(DEFAULT_AGENT_KINDS, agent)) return null;
  const allowed = kindsByAgent?.[agent] || DEFAULT_AGENT_KINDS[agent];
  if (allowed.includes(jobKind)) return null;
  return `${agent} takes only ${allowed.length ? allowed.join(' and ') : 'no'} jobs (agents.${agent}.kinds), not ${jobKind}. Hand it off: hub handoff --agent ${agent} --summary "..." --next "..." (say why).`;
}

/** kindRefusal for a task, from the config. */
export function taskKindRefusal(agent, task, jobType, config) {
  return kindRefusal(agent, jobKindOf(task, jobType), agentKindsSettings(config).kinds);
}
