import { HubError } from './errors.js';
import { WORKFLOW_PHASES, prLinks } from './workflow.js';

/**
 * GH-349: workflows, the list of steps a task goes through (Casey's design of 2026-12-10).
 *
 * A workflow is a named list of steps (phases). The hub ships five; the list, the default and the
 * topics that force the full workflow are shared settings (workflows.list, workflows.default,
 * workflows.forced, workflows.goesLiveByDefault). A task keeps a copy of its steps from the moment
 * it was created (task.steps), so editing a workflow never changes work already under way.
 *
 * Steps are named by the job, never by an AI. "plan" and "code" are accepted for the hub's
 * planning and dev phases. A step ending in "?" (only runbook? and deploy?) runs only when the task
 * goes live (task.goesLive).
 *
 * Fixed rule, not a setting: a workflow that has code (dev) always has review after it, and review
 * can't be skipped while the task has code. Casey's merge and deploy approval are enforced elsewhere
 * (AH-0167) and no step list can remove them.
 */

export const STEP_ALIASES = Object.freeze({ plan: 'planning', code: 'dev', development: 'dev', testing: 'test', tests: 'test' });
export const STEP_NAMES = Object.freeze({ planning: 'plan', dev: 'code' });
const CONDITIONAL = new Set(['runbook', 'deploy']);
const ORDER = (phase) => WORKFLOW_PHASES.indexOf(phase);
const STEP_LIST = 'triage, plan, spec, design, code, test, review, runbook, deploy';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export const BUILTIN_WORKFLOWS = Object.freeze({
  full: Object.freeze({
    description: 'New features, anything risky, and any change to how an AI is run, signed in or billed.',
    steps: Object.freeze(['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook?', 'deploy?']),
  }),
  standard: Object.freeze({
    description: 'Normal changes that need thought but no new design.',
    steps: Object.freeze(['triage', 'planning', 'spec', 'dev', 'test', 'review', 'runbook?', 'deploy?']),
  }),
  'quick-fix': Object.freeze({
    description: 'A bug with a clear cause. The spec is three lines: what is broken, what fixed looks like, and the test that proves it.',
    steps: Object.freeze(['triage', 'spec', 'dev', 'test', 'review', 'runbook?', 'deploy?']),
  }),
  'fast-track': Object.freeze({
    description: 'Tiny, low-risk changes: wording, docs, a small setting. No triage or plan.',
    steps: Object.freeze(['dev', 'test', 'review', 'runbook?', 'deploy?']),
  }),
  research: Object.freeze({
    description: 'Triage or research only: a report or new tasks, never code.',
    steps: Object.freeze(['triage', 'planning']),
  }),
});

/**
 * GH-350: what each step does, what it produces and when it is done (the done check its reviewer
 * tests against), as Casey approved them on 2026-12-10. The workflows.steps setting changes any of
 * them; the prompts for the AI doing a step and for its reviewer use them.
 */
export const DEFAULT_STEP_TEXT = Object.freeze({
  triage: Object.freeze({
    does: 'Reads a new issue or task, sorts it, sizes it and suggests a workflow.',
    produces: 'A priority, the workflow its size and risk call for (hub task workflow <id> <name>), and duplicates linked.',
    doneWhen: 'The task has a workflow and a priority, or is cancelled as a duplicate or not needed.',
  }),
  planning: Object.freeze({
    does: 'Decides whether and how to do it ("should we, and can we?"). Researches the docs, configs and vendor terms that prove it can work.',
    produces: 'The goal, the scope and what is left out, rough steps, risks, the sources checked, and go or no-go.',
    doneWhen: 'The reviewer agrees it is possible and within vendor terms. A blocker stops the task and goes to the person as a question.',
  }),
  spec: Object.freeze({
    does: 'Says exactly what the finished change does, and how we prove it ("exactly what will it do, and how do we prove it?").',
    produces: 'The exact behavior, edge cases, error messages, and the list of checks (tests) that prove it.',
    doneWhen: 'Every behavior has a check, and nothing in it contradicts the plan.',
  }),
  design: Object.freeze({
    does: 'Lays out the code: which files and parts change, and how they fit.',
    produces: 'A short design note.',
    doneWhen: 'The reviewer agrees it meets the spec without needless change.',
  }),
  dev: Object.freeze({
    does: 'Writes the change, with tests, and opens a pull request.',
    produces: 'Code and a pull request linked to the task.',
    doneWhen: 'The pull request builds and the AI\'s own checks pass.',
  }),
  test: Object.freeze({
    does: 'Runs the spec\'s checks and the full automatic test suite against the pull request.',
    produces: 'A test report (a task note), with any failure sent back to code.',
    doneWhen: 'Every spec check passes and the automatic tests (CI) on the pull request are green.',
  }),
  review: Object.freeze({
    does: 'An AI from a different company reviews the code and the test report.',
    produces: 'A verdict: pass, changes, or fail.',
    doneWhen: 'Pass. Changes or fail send it back to code, then one re-review.',
  }),
  runbook: Object.freeze({
    does: 'Writes the steps to deploy it, check it works, and undo it.',
    produces: 'A runbook linked to the task.',
    doneWhen: 'The reviewer could follow it without asking questions.',
  }),
  deploy: Object.freeze({
    does: 'Puts the change live, only after the person approves.',
    produces: 'The change live, and checked.',
    doneWhen: 'The person approved, it went live, and the runbook\'s checks pass.',
  }),
});
const STEP_TEXT_FIELDS = Object.freeze(['does', 'produces', 'doneWhen']);
/** GH-350: workflows.requireCi: the automatic tests (CI) on a task's pull request must pass. */
export const DEFAULT_REQUIRE_CI = true;

export const DEFAULT_WORKFLOW = 'standard';
/** workflows.default "none": a task nobody gave a workflow moves between phases freely, as before. */
export const NO_WORKFLOW = 'none';
export const FORCED_WORKFLOW = 'full';
export const DEFAULT_FORCED_TOPICS = Object.freeze([
  'sign-in', 'billing', 'subscription', 'vendor terms', 'credentials', 'security', 'merge rules', 'deploy rules',
]);
export const DEFAULT_GOES_LIVE = true;

/** One step as typed ("plan", "code", "deploy?") -> its stored form ("planning", "dev", "deploy?"). */
export function normalizeStep(raw, where = 'A step') {
  let s = String(raw ?? '').trim().toLowerCase();
  const ifLive = s.endsWith('?');
  if (ifLive) s = s.slice(0, -1).trim();
  const phase = STEP_ALIASES[s] || s;
  if (!WORKFLOW_PHASES.includes(phase)) {
    throw new HubError(`${where}: unknown step ${JSON.stringify(raw)}. Steps: ${STEP_LIST} (runbook? and deploy? run only when the task goes live).`);
  }
  if (ifLive && !CONDITIONAL.has(phase)) {
    throw new HubError(`${where}: only runbook? and deploy? can depend on the task going live, not ${JSON.stringify(raw)}.`);
  }
  return ifLive ? `${phase}?` : phase;
}

const phaseOfStep = (step) => step.replace(/\?$/, '');

/** Checks one workflow's steps: known, in the hub's order, no repeats, and review after code. */
export function validateSteps(rawSteps, where = 'The workflow') {
  let list = rawSteps;
  if (typeof list === 'string') list = list.split(',').map((x) => x.trim()).filter(Boolean);
  if (!Array.isArray(list) || !list.length) throw new HubError(`${where} needs at least one step (${STEP_LIST}).`);
  const steps = [];
  for (const raw of list) {
    const step = normalizeStep(raw, where);
    const phase = phaseOfStep(step);
    if (steps.some((s) => phaseOfStep(s) === phase)) throw new HubError(`${where} lists ${STEP_NAMES[phase] || phase} twice.`);
    const last = steps.at(-1);
    if (last && ORDER(phaseOfStep(last)) > ORDER(phase)) {
      throw new HubError(`${where}: steps must be in the hub's order (${STEP_LIST}); ${STEP_NAMES[phase] || phase} comes before ${STEP_NAMES[phaseOfStep(last)] || phaseOfStep(last)}.`);
    }
    steps.push(step);
  }
  const phases = steps.map(phaseOfStep);
  if (phases.includes('dev') && !phases.includes('review')) {
    throw new HubError(`${where} has code but no review. A different company's AI always reviews code; that can't be left out.`);
  }
  if (phases.includes('test') && !phases.includes('dev')) {
    throw new HubError(`${where} has test but no code. Test runs the checks against the code's pull request.`);
  }
  if (phases.includes('review') && !phases.includes('dev')) {
    throw new HubError(`${where} has review but no code. Review is the check of the code step; every other step is reviewed on its own.`);
  }
  return steps;
}

/** Checks a whole workflows.list value: { name: { description, steps } }. */
export function validateWorkflowList(raw, where = 'workflows.list') {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { throw new HubError(`${where} must be a JSON object (${e.message}).`); }
  }
  if (!isPlainObject(obj) || !Object.keys(obj).length) {
    throw new HubError(`${where} must be an object of workflows, e.g. {"fast-track": {"description": "...", "steps": ["code", "review"]}}.`);
  }
  const out = {};
  for (const [rawName, entry] of Object.entries(obj)) {
    const name = String(rawName).trim().toLowerCase();
    if (!NAME_RE.test(name)) throw new HubError(`${where}: workflow names use letters, digits and dashes (up to 40), not ${JSON.stringify(rawName)}.`);
    const def = Array.isArray(entry) || typeof entry === 'string' ? { steps: entry } : entry;
    if (!isPlainObject(def)) throw new HubError(`${where}.${name} must be {"description": "...", "steps": [...]}.`);
    const description = def.description === undefined ? '' : def.description;
    if (typeof description !== 'string' || description.length > 300) throw new HubError(`${where}.${name}.description must be text of up to 300 characters.`);
    out[name] = { description: description.trim(), steps: validateSteps(def.steps, `Workflow "${name}"`) };
  }
  return out;
}

/**
 * Checks a workflows.steps value: { "<step>": { does, produces, doneWhen } }, any step and any of
 * the three texts. What it leaves out keeps the built-in text (stepText).
 */
export function validateStepText(raw, where = 'workflows.steps') {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (e) { throw new HubError(`${where} must be a JSON object (${e.message}).`); }
  }
  if (!isPlainObject(obj)) throw new HubError(`${where} must be an object, e.g. {"test": {"doneWhen": "..."}}.`);
  const out = {};
  for (const [rawStep, entry] of Object.entries(obj)) {
    const step = normalizeStep(rawStep, where);
    if (step.endsWith('?')) throw new HubError(`${where}: name the step without "?" (${JSON.stringify(rawStep)}).`);
    if (!isPlainObject(entry)) throw new HubError(`${where}.${rawStep} must be {"does": "...", "produces": "...", "doneWhen": "..."}.`);
    const texts = {};
    for (const [field, text] of Object.entries(entry)) {
      if (!STEP_TEXT_FIELDS.includes(field)) throw new HubError(`${where}.${rawStep}: unknown field "${field}" (${STEP_TEXT_FIELDS.join(', ')}).`);
      if (typeof text !== 'string' || !text.trim() || text.length > 600) throw new HubError(`${where}.${rawStep}.${field} must be text of 1 to 600 characters.`);
      texts[field] = text.trim();
    }
    out[step] = { ...(out[step] || {}), ...texts };
  }
  return out;
}

/** What a step does, produces and when it is done: the workflows.steps setting over the built-in text. */
export function stepText(phase, config = null) {
  const base = DEFAULT_STEP_TEXT[phase];
  if (!base) return null;
  let custom = {};
  try {
    const raw = isPlainObject(config) && isPlainObject(config.workflows) ? config.workflows.steps : undefined;
    if (raw != null) custom = validateStepText(raw)[phase] || {};
  } catch {
    custom = {};
  }
  return { ...base, ...custom };
}

function validateTopics(raw, where = 'workflows.forced') {
  let list = raw;
  if (typeof list === 'string') {
    const s = list.trim();
    if (s.startsWith('[')) {
      try { list = JSON.parse(s); } catch (e) { throw new HubError(`${where} must be a JSON array or a comma-separated list (${e.message}).`); }
    } else list = s ? s.split(',') : [];
  }
  if (!Array.isArray(list) || list.some((t) => typeof t !== 'string' || !t.trim())) {
    throw new HubError(`${where} must be a list of topics, e.g. security,billing.`);
  }
  return [...new Set(list.map((t) => t.trim().toLowerCase()))];
}

function validateDefaultName(raw, list, where = 'workflows.default') {
  const name = String(raw ?? '').trim().toLowerCase();
  if (name === NO_WORKFLOW) return name;
  if (!Object.hasOwn(list, name)) throw new HubError(`${where} must name a workflow (${Object.keys(list).join(', ')}), or none, not ${JSON.stringify(raw)}.`);
  return name;
}

/** Parses one workflows.* setting value as typed (key is the part after "workflows."). */
export function parseWorkflowSetting(name, raw, config = null) {
  if (name === 'list') return validateWorkflowList(raw);
  if (name === 'forced') return validateTopics(raw);
  if (name === 'default') return validateDefaultName(raw, safeWorkflowSettings(config).list);
  if (name === 'goesLiveByDefault' || name === 'requireCi') {
    if (typeof raw === 'boolean') return raw;
    const s = String(raw ?? '').trim().toLowerCase();
    if (['true', 'on', 'yes'].includes(s)) return true;
    if (['false', 'off', 'no'].includes(s)) return false;
    throw new HubError(`workflows.${name} must be true or false, not ${JSON.stringify(raw)}.`);
  }
  if (name === 'steps') return validateStepText(raw);
  throw new HubError(`Unknown workflow setting workflows.${name}.`);
}

/** Every workflow setting, checked. Throws on an invalid value (see safeWorkflowSettings). */
export function workflowSettings(config) {
  const w = isPlainObject(config) ? config.workflows : undefined;
  if (w !== undefined && w !== null && !isPlainObject(w)) throw new HubError('The "workflows" setting must be an object.');
  const list = w?.list == null ? structuredClone(BUILTIN_WORKFLOWS) : validateWorkflowList(w.list);
  const def = w?.default == null ? DEFAULT_WORKFLOW : String(w.default).trim().toLowerCase();
  const forced = w?.forced == null ? [...DEFAULT_FORCED_TOPICS] : validateTopics(w.forced);
  const goesLiveByDefault = w?.goesLiveByDefault == null ? DEFAULT_GOES_LIVE : parseWorkflowSetting('goesLiveByDefault', w.goesLiveByDefault);
  const requireCi = w?.requireCi == null ? DEFAULT_REQUIRE_CI : parseWorkflowSetting('requireCi', w.requireCi);
  const steps = w?.steps == null ? {} : validateStepText(w.steps);
  return { list, default: def, forced, goesLiveByDefault, requireCi, steps };
}

/** workflowSettings, falling back to the built-in defaults part by part, with diagnostics. */
export function safeWorkflowSettings(config) {
  const w = isPlainObject(config) && isPlainObject(config.workflows) ? config.workflows : {};
  const diagnostics = [];
  const part = (key, fallback, parse) => {
    if (w[key] == null) return fallback();
    try { return parse(w[key]); } catch (e) {
      diagnostics.push({ path: `workflows.${key}`, key: `workflows.${key}`, agent: null, message: `${e.message} Using the default.`, fix: `hub config unset workflows.${key}` });
      return fallback();
    }
  };
  const list = part('list', () => structuredClone(BUILTIN_WORKFLOWS), validateWorkflowList);
  const forced = part('forced', () => [...DEFAULT_FORCED_TOPICS], validateTopics);
  const goesLiveByDefault = part('goesLiveByDefault', () => DEFAULT_GOES_LIVE, (v) => parseWorkflowSetting('goesLiveByDefault', v));
  // A broken requireCi keeps the protection on (its default).
  const requireCi = part('requireCi', () => DEFAULT_REQUIRE_CI, (v) => parseWorkflowSetting('requireCi', v));
  const steps = part('steps', () => ({}), validateStepText);
  let def = part('default', () => DEFAULT_WORKFLOW, (v) => String(v).trim().toLowerCase());
  if (def !== NO_WORKFLOW && !Object.hasOwn(list, def)) {
    if (w.default != null) diagnostics.push({ path: 'workflows.default', key: 'workflows.default', agent: null, message: `workflows.default names "${def}", which isn't in the workflow list. Using ${Object.hasOwn(list, DEFAULT_WORKFLOW) ? DEFAULT_WORKFLOW : Object.keys(list)[0]}.`, fix: 'hub config unset workflows.default' });
    def = Object.hasOwn(list, DEFAULT_WORKFLOW) ? DEFAULT_WORKFLOW : Object.keys(list)[0];
  }
  if (forced.length && !Object.hasOwn(list, FORCED_WORKFLOW)) {
    diagnostics.push({ path: 'workflows.list', key: 'workflows.list', agent: null, message: `Topics in workflows.forced need a workflow named "${FORCED_WORKFLOW}"; using the built-in one for them.`, fix: 'hub workflow set full ...' });
    list[FORCED_WORKFLOW] = structuredClone(BUILTIN_WORKFLOWS[FORCED_WORKFLOW]);
  }
  return { list, default: def, forced, goesLiveByDefault, requireCi, steps, diagnostics };
}

const labelNames = (labels) => (Array.isArray(labels) ? labels : [])
  .map((l) => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase())
  .filter(Boolean);

/** The workflow a label names (workflow:<name> or workflow: <name>), or null. */
export function workflowLabel(labels) {
  for (const label of labelNames(labels)) {
    const m = /^workflow\s*[:=]\s*([a-z0-9-]+)$/.exec(label);
    if (m) return m[1];
  }
  return null;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A topic word without its plain ending, so other forms of it match: billing -> bill, merge -> merg. */
function wordStem(word) {
  let w = word.toLowerCase();
  for (const end of ['ing', 'ed', 's']) {
    if (w.endsWith(end) && w.length - end.length >= 3) { w = w.slice(0, -end.length); break; }
  }
  return w.length > 3 && w.endsWith('e') ? w.slice(0, -1) : w;
}

/** The forced topic a task is about (its title, details or a label), or null. */
export function forcedTopic(task, topics) {
  const text = `${task.title || ''}\n${task.details || ''}`.toLowerCase();
  const labels = labelNames(task.labels);
  for (const topic of topics) {
    // Each word matches its plain forms ("signs in", "billed" for billing, "credential" for
    // credentials, "merged" for merge), with spaces or dashes between words.
    const words = topic.split(/[\s-]+/).filter(Boolean).map((w) => `${escapeRe(wordStem(w))}(?:e|es|ed|ing|s|d)?`).join('[\\s-]*');
    if (!words) continue;
    if (new RegExp(`(^|[^a-z0-9])${words}($|[^a-z0-9])`).test(text)) return topic;
    if (labels.some((l) => l === topic.replace(/\s+/g, '-') || l === topic)) return topic;
  }
  return null;
}

/**
 * Which workflow a new task follows, first match wins: a forced topic (full, whatever was picked);
 * the workflow asked for (--workflow, or a workflow:<name> label); a triage or research task
 * (research, when that workflow exists); otherwise the default. Returns null when the task uses the
 * older phases.bySize sizes instead (handled by the caller).
 */
export function resolveWorkflow(task, settings) {
  const warnings = [];
  let asked = task.workflow ? String(task.workflow).trim().toLowerCase() : workflowLabel(task.labels);
  if (asked && !Object.hasOwn(settings.list, asked)) {
    const known = `Workflows: ${Object.keys(settings.list).join(', ')} (hub workflow list).`;
    if (task.workflow) throw new HubError(`There's no workflow "${asked}". ${known}`);
    // A label (often from a GitHub issue) naming a workflow that doesn't exist is only a warning, so
    // one stale or misspelled label can't stop issues from being imported.
    warnings.push(`The label workflow:${asked} names no workflow, so it was ignored. ${known}`);
    asked = null;
  }
  const topic = forcedTopic(task, settings.forced);
  if (topic && Object.hasOwn(settings.list, FORCED_WORKFLOW)) {
    if (asked && asked !== FORCED_WORKFLOW) warnings.push(`It's about ${topic}, so it uses the ${FORCED_WORKFLOW} workflow, not ${asked} (workflows.forced).`);
    return { name: FORCED_WORKFLOW, chosenBy: `topic: ${topic}`, warnings };
  }
  if (asked) return { name: asked, chosenBy: task.workflow ? 'asked' : 'label', warnings };
  if (settings.default === NO_WORKFLOW) return { name: NO_WORKFLOW, chosenBy: 'default', warnings };
  if (['triage', 'research'].includes(task.kind) && Object.hasOwn(settings.list, 'research')) return { name: 'research', chosenBy: `kind: ${task.kind}`, warnings };
  return { name: settings.default, chosenBy: 'default', warnings };
}

/** The steps a task still has to go through, in order: its copied steps, less skips and live-only steps. */
export function effectiveSteps(task) {
  if (!Array.isArray(task?.steps) || !task.steps.length) return null;
  const skipped = new Set((task.skips || []).map((s) => (typeof s === 'string' ? s : s?.phase)));
  const live = task.goesLive !== false;
  return task.steps
    .filter((s) => !s.endsWith('?') || live)
    .map(phaseOfStep)
    .filter((p) => !skipped.has(p));
}

/** Why a step can't be skipped on this task, or null. */
export function skipRefusal(task, phase) {
  const steps = (task.steps || []).map(phaseOfStep);
  if (!steps.includes(phase)) return `${STEP_NAMES[phase] || phase} isn't a step of this task's workflow (${task.workflow}).`;
  if (phase === 'review' && steps.includes('dev') && !(task.skips || []).some((s) => (s?.phase || s) === 'dev')) {
    return 'Review of the code by a different company\'s AI can never be skipped.';
  }
  const left = effectiveSteps(task).filter((p) => p !== phase);
  if (!left.length) return 'That would leave the task with no steps. Cancel it instead.';
  return null;
}

/**
 * Where a forward move from `from` to `to` really goes on a task with steps. A move to a phase the
 * task's workflow leaves out goes on to its next step instead; a move that would jump over a step
 * still to do is refused. Returns { to, redirected, skipped } (skipped: steps the move would jump).
 * Going back, cancelling, staying put or a task with no steps: unchanged.
 */
export function stepDestination(task, from, to) {
  const steps = effectiveSteps(task);
  if (!steps || to === 'cancelled' || to === from) return { to, redirected: false, skipped: [] };
  const target = to === 'done' ? Infinity : ORDER(to);
  const here = ORDER(from);
  if (from === 'done' || from === 'cancelled' || (to !== 'done' && target <= here)) return { to, redirected: false, skipped: [] };
  let dest = to;
  if (to !== 'done' && !steps.includes(to)) dest = steps.find((p) => ORDER(p) > target) || 'done';
  const destOrder = dest === 'done' ? Infinity : ORDER(dest);
  const skipped = steps.filter((p) => ORDER(p) > here && ORDER(p) < destOrder && ORDER(p) < target);
  return { to: dest, redirected: dest !== to, skipped };
}

/** The next step after `phase` on a task with steps ('done' after the last), or null without steps. */
export function nextStep(task, phase) {
  const steps = effectiveSteps(task);
  if (!steps) return null;
  const here = ORDER(phase);
  return steps.find((p) => ORDER(p) > here) || 'done';
}

/** True when `steps` keeps every step of the task's current (unskipped) steps: a move up. */
/**
 * GH-353: how a change of workflow changes the task's steps: 'up' (adds steps, loses none), 'down'
 * (loses steps, adds none), 'same', or 'other' (both). Recorded on the workflow event for reports.
 */
export function workflowChange(task, steps) {
  const now = new Set((task.steps || []).map(phaseOfStep));
  const next = new Set(steps.map(phaseOfStep));
  const adds = [...next].some((p) => !now.has(p));
  const loses = [...now].some((p) => !next.has(p));
  return adds && !loses ? 'up' : loses && !adds ? 'down' : adds ? 'other' : 'same';
}

export function isMoveUp(task, steps) {
  const now = new Set((task.steps || []).map(phaseOfStep));
  const next = new Set(steps.map(phaseOfStep));
  return [...now].every((p) => next.has(p));
}

export const stepLabel = (phase) => STEP_NAMES[phase] || phase;
export const formatSteps = (steps) => steps.map((s) => (s.endsWith('?') ? `${stepLabel(phaseOfStep(s))} (if it goes live)` : stepLabel(s))).join(' -> ');

// ---------- GH-350: the automatic tests (CI) on a task's pull request ----------

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

/**
 * The state of the automatic tests from GitHub's check runs and commit statuses for one commit:
 * { state: passing|failing|pending|none, failing: [names], pending: [names], total }.
 */
export function ciState(checkRuns = [], statuses = []) {
  const failing = [];
  const pending = [];
  let total = 0;
  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    total += 1;
    const name = String(run?.name || 'a check');
    if (String(run?.status || '').toLowerCase() !== 'completed') pending.push(name);
    else if (!PASSING_CONCLUSIONS.has(String(run?.conclusion || '').toLowerCase())) failing.push(name);
  }
  // Commit statuses list every report, newest first: the first one for each context counts.
  const seen = new Set();
  for (const st of Array.isArray(statuses) ? statuses : []) {
    const name = String(st?.context || 'a status');
    if (seen.has(name)) continue;
    seen.add(name);
    total += 1;
    const state = String(st?.state || '').toLowerCase();
    if (state === 'pending') pending.push(name);
    else if (state !== 'success') failing.push(name);
  }
  const state = failing.length ? 'failing' : pending.length ? 'pending' : total ? 'passing' : 'none';
  return { state, failing, pending, total };
}

/**
 * The pull requests a CI result covers: every one linked to the task, as one key (their URLs, in
 * link order). Codex review of PR 358: the tests on each linked pull request count, not the first only.
 */
export function ciPrKey(task) {
  return prLinks(task).map((l) => l.url).join(' ');
}

/** One line for the task's history: "CI passing (12 checks) on <pr> at abc1234". */
export function ciSummary(ci) {
  const shas = String(ci.sha || '').split(',').filter(Boolean);
  const at = shas.length ? ` at ${shas.map((x) => x.slice(0, 7)).join(', ')}` : '';
  ci = { ...ci, pr: String(ci.pr || '').split(' ').join(', ') };
  if (ci.state === 'failing') return `CI failing on ${ci.pr}${at}: ${ci.failing.join(', ')}`;
  if (ci.state === 'pending') return `CI still running on ${ci.pr}${at} (${ci.pending.length} of ${ci.total} checks)`;
  if (ci.state === 'none') return `No automatic tests (CI) on ${ci.pr}${at}`;
  return `CI passing (${ci.total} check${ci.total === 1 ? '' : 's'}) on ${ci.pr}${at}`;
}

/** True when a move from `from` to `to` must have passing CI: leaving test, or moving past review. */
export function ciCheckPoint(from, to) {
  if (to === 'cancelled' || to === from || from === 'done' || from === 'cancelled') return false;
  const t = to === 'done' ? Infinity : ORDER(to);
  const f = ORDER(from);
  if (!(t > f)) return false;
  if (from === 'test') return true;
  return ['dev', 'review'].includes(from) && t > ORDER('review');
}

/**
 * Why a move can't go ahead under workflows.requireCi, or null. Applies to a task with code: a
 * linked pull request, or a code step in its workflow.
 */
export function ciRefusal(task, from, to, settings) {
  if (!settings?.requireCi || !ciCheckPoint(from, to)) return null;
  const links = prLinks(task);
  const link = links.length ? { url: links.map((l) => l.url).join(', ') } : null;
  const tail = ' (workflows.requireCi; only the person can turn it off or force the move.)';
  if (!link) {
    if (!(task.steps || []).map(phaseOfStep).includes('dev')) return null;
    return `${task.id} has no pull request linked, so the hub can't check its automatic tests (CI). Link it: hub task link ${task.id} pr <url>${tail}`;
  }
  const ci = task.ci;
  if (!ci || ci.pr !== ciPrKey(task)) return `The automatic tests (CI) on ${link.url} haven't been checked yet. Check them: hub task ci ${task.id}${tail}`;
  if (ci.state === 'passing') return null;
  if (ci.state === 'failing') return `The automatic tests (CI) on ${link.url} failed (${ci.failing.join(', ')}). Fix them in code: hub task phase ${task.id} dev${tail}`;
  if (ci.state === 'pending') return `The automatic tests (CI) on ${link.url} are still running. When they finish, check again: hub task ci ${task.id}${tail}`;
  return `${ci.none?.length ? ci.none.join(', ') : link.url} has no automatic tests (CI) on GitHub, so nothing shows the code works. Add them, or ask the person${tail}`;
}
