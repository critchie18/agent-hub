/**
 * GH-351: each AI's primary roles, the steps it is first choice for. Roles are preferences, never
 * locks: an AI out of usage, near its reserve, not allowed the kind of job (agents.<ai>.kinds), or
 * the author of the work under review is passed over, and the next AI does the step.
 *
 * Shared settings (the same on every computer, changed through hub config / hub role or the
 * hub_settings_set and hub_role_set tools):
 *   roles.primary   { "<ai>": ["<step>", ...] }   which steps each AI is first choice for
 *   roles.whenBusy  "wait" | "next"               first choice only busy with another job: wait for it, or move on
 */
import { HubError } from './errors.js';
import { RUNNER_ORDER } from './signin-guard.js';
import { jobKindOf } from './agent-kinds.js';
import { STEP_NAMES } from './task-workflows.js';

/** The steps a role can name: the workflow steps by job, plus research. */
export const ROLE_STEPS = Object.freeze(['triage', 'research', 'plan', 'spec', 'design', 'code', 'test', 'review', 'runbook', 'deploy']);
const ROLE_ALIASES = Object.freeze({ planning: 'plan', dev: 'code', development: 'code', coding: 'code', testing: 'test', tests: 'test', reviews: 'review' });

/** The starting roles Casey approved on 2026-12-10 (design doc), changeable at any time. */
export const DEFAULT_ROLES = Object.freeze({
  claude: Object.freeze(['code']),
  antigravity: Object.freeze(['plan', 'spec', 'design']),
  codex: Object.freeze(['review']),
  grok: Object.freeze(['test', 'runbook']),
  muse: Object.freeze(['triage', 'research']),
});
export const WHEN_BUSY = Object.freeze(['wait', 'next']);
export const DEFAULT_WHEN_BUSY = 'wait';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** One role step from text: "Plan", "dev" and "coding" are accepted. Throws on an unknown step. */
export function roleStep(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  const step = ROLE_ALIASES[s] || s;
  if (!ROLE_STEPS.includes(step)) throw new HubError(`"${raw}" isn't a step an AI can have as a role. Steps: ${ROLE_STEPS.join(', ')}.`);
  return step;
}

/** A list of role steps from an array or "plan,spec" text; an empty list is allowed (no primary role). */
export function parseRoleSteps(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text.startsWith('[')) {
      try { list = JSON.parse(text); } catch { throw new HubError('Give the steps as a comma-separated list or a JSON array, e.g. plan,spec.'); }
    } else list = text && text !== 'none' ? text.split(',') : [];
  }
  if (!Array.isArray(list)) throw new HubError('Give the steps as a comma-separated list or a JSON array, e.g. plan,spec.');
  return [...new Set(list.map(roleStep))];
}

/**
 * Checks roles.primary: an object of AI names to lists of steps. AIs not listed keep their default
 * roles; give an AI [] to take every primary role from it.
 */
export function parseRoles(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { throw new HubError('roles.primary must be an object of AIs to steps, e.g. {"claude": ["code"], "codex": ["review"]}.'); }
  }
  if (!isPlainObject(value)) throw new HubError('roles.primary must be an object of AIs to steps, e.g. {"claude": ["code"], "codex": ["review"]}.');
  const out = {};
  for (const [agent, steps] of Object.entries(value)) {
    const name = String(agent).trim().toLowerCase();
    if (!RUNNER_ORDER.includes(name)) throw new HubError(`roles.primary names "${agent}", which isn't an AI the hub runs (${RUNNER_ORDER.join(', ')}).`);
    out[name] = parseRoleSteps(steps);
  }
  return out;
}

export function parseWhenBusy(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!WHEN_BUSY.includes(v)) throw new HubError(`roles.whenBusy must be "wait" or "next", not ${JSON.stringify(raw)}.`);
  return v;
}

/** Checks a new value of a roles.* setting (name: primary or whenBusy). */
export function parseRoleSetting(name, raw) {
  if (name === 'primary') return parseRoles(raw);
  if (name === 'whenBusy') return parseWhenBusy(raw);
  throw new HubError(`There's no setting roles.${name}.`);
}

/**
 * The roles in effect: the defaults with roles.primary laid over them per AI, and roles.whenBusy.
 * A broken value falls back to the default, with a diagnostic, so routing never stops on it.
 */
export function rolesSettings(config) {
  const section = isPlainObject(config?.roles) ? config.roles : {};
  const diagnostics = [];
  let primary = Object.fromEntries(Object.entries(DEFAULT_ROLES).map(([a, s]) => [a, [...s]]));
  if (section.primary !== undefined && section.primary !== null) {
    try {
      primary = { ...primary, ...parseRoles(section.primary) };
    } catch (e) {
      diagnostics.push({ path: 'roles.primary', key: 'roles.primary', agent: null, message: `${e.message} Using the default roles.`, fix: 'hub config unset roles.primary' });
    }
  }
  let whenBusy = DEFAULT_WHEN_BUSY;
  if (section.whenBusy !== undefined && section.whenBusy !== null) {
    try {
      whenBusy = parseWhenBusy(section.whenBusy);
    } catch (e) {
      diagnostics.push({ path: 'roles.whenBusy', key: 'roles.whenBusy', agent: null, message: `${e.message} Waiting (the default).`, fix: 'hub config unset roles.whenBusy' });
    }
  }
  return { primary, whenBusy, diagnostics };
}

/** The step a job is, in role terms: review, triage, research, plan, spec, design, code, test, runbook or deploy. */
export function jobStep(task, jobType = 'work') {
  if (jobType === 'review') return 'review';
  const kind = jobKindOf(task, jobType);
  if (kind === 'triage' || kind === 'research') return kind;
  const phase = task?.phase || 'dev';
  return STEP_NAMES[phase] || phase;
}

/** The AIs with `step` as a primary role, in the order RUNNER_ORDER lists them. */
export function primaryFor(step, primary) {
  return RUNNER_ORDER.filter((agent) => (primary?.[agent] || []).includes(step));
}

/** True when some step has more than one primary AI, so ranking them needs usage data. */
export function rolesNeedUsage(primary) {
  return ROLE_STEPS.some((step) => primaryFor(step, primary).length > 1);
}

/** "claude: code; antigravity: plan, spec, design; ..." */
export function formatRoles(primary) {
  return RUNNER_ORDER.map((a) => `${a}: ${(primary?.[a] || []).join(', ') || '(none)'}`).join('; ');
}
