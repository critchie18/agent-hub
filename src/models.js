/**
 * GH-352: the model (and effort) each AI uses for hub jobs, optionally per step. Shared settings,
 * the same on every computer, changed through hub model / hub config or the hub_model_set and
 * hub_settings_set tools:
 *   models.perAi        { "<ai>": "<model>" | { "model", "effort", "steps": { "<step>": "<model>" | { "model", "effort" } } } }
 *   models.whenLimited  "next-ai" | "wait"   first-choice AI out of usage: give the step to the next AI, or wait for it
 *
 * Only models the AI's own subscription plan includes. Each AI's main model (and each step's) is
 * from its own company, and models that bill beyond the plan (Claude's Fable and 1M-context models
 * can use paid usage credits) are refused. The tool's own model list is checked by hub doctor on each computer.
 *
 * Antigravity's plan has two separate allowances: one for Google's Gemini models and one for the
 * Claude models it offers ("Claude and GPT models" in agy usage). models.perAi.antigravity.whenOut
 * names one of those Claude models, used while the Gemini allowance is used up (Casey, 2026-12-11).
 * Work done on it counts as Anthropic's when the hub picks a reviewer, so a review by a different AI
 * is still by a different company: Claude Code doesn't review it, and Antigravity on Claude doesn't
 * review Claude Code's work.
 */
import { HubError } from './errors.js';
import { RUNNER_ORDER, grokModelProblem } from './signin-guard.js';
import { grokModelFor } from './config.js';
import { roleStep, jobStep } from './roles.js';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Effort levels each AI's command line takes (checked against each tool's --help, Dec 2026). */
export const EFFORTS = Object.freeze({
  claude: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  codex: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  antigravity: Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  grok: Object.freeze(['low', 'medium', 'high']),
  // Muse also lists "ultra"; whether that tier stays inside the Everyday plan isn't clear, so it isn't offered.
  muse: Object.freeze(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
});

/**
 * What a hub job uses when nothing is set. Claude: Sonnet at medium effort (user decision n-addhs);
 * Grok: agents.grok.model in config.json, else grok-4.7 (never the CLI's own auto choice); the
 * others: the tool's own default.
 */
export const DEFAULT_MODELS = Object.freeze({
  claude: Object.freeze({ model: 'sonnet', effort: 'medium' }),
  codex: Object.freeze({}),
  antigravity: Object.freeze({}),
  grok: Object.freeze({}),
  muse: Object.freeze({}),
});

export const WHEN_LIMITED = Object.freeze(['next-ai', 'wait']);
export const DEFAULT_WHEN_LIMITED = 'next-ai';

const ID = /^[a-z0-9][a-z0-9.-]*$/;
const OWN_COMPANY = {
  claude: { test: (m) => /^(sonnet|opus|haiku)$/.test(m) || /^claude-(opus|sonnet|haiku)-[a-z0-9.-]+$/.test(m), what: 'sonnet, opus, haiku or a claude-opus-*, claude-sonnet-* or claude-haiku-* model' },
  codex: { test: (m) => /^(gpt-|codex-)[a-z0-9.-]+$/.test(m) || /^o\d[a-z0-9.-]*$/.test(m), what: 'an OpenAI model (gpt-*), as listed by: codex debug models' },
  antigravity: { test: (m) => /^gemini-[a-z0-9.-]+$/.test(m), what: 'a Gemini model (gemini-*), as listed by: agy models' },
  grok: { test: (m) => !grokModelProblem(m), what: 'a Grok model (grok-*), as listed by: grok models' },
  muse: { test: (m) => /^muse-[a-z0-9.-]+$/.test(m), what: 'a Muse model (muse-*), as listed by: muse exec --list-models' },
};

/**
 * The separate allowances in an AI's plan, in the order its jobs use them: the first is its own
 * company's models; a later one is used only through models.perAi.<ai>.whenOut. `usage` is how
 * hub usage names the allowance's windows ("Gemini 5-hour", "Claude and GPT weekly").
 */
export const ALLOWANCES = Object.freeze({
  antigravity: Object.freeze([
    Object.freeze({ id: 'gemini', label: 'Gemini', usage: 'Gemini', vendor: 'google', test: (m) => /^gemini-[a-z0-9.-]+$/.test(m) }),
    Object.freeze({ id: 'claude', label: 'Claude', usage: 'Claude and GPT', vendor: 'anthropic', test: (m) => /^claude-(opus|sonnet)-[a-z0-9.-]+$/.test(m), what: 'one of the Claude models Antigravity\'s plan includes (claude-opus-* or claude-sonnet-*), as listed by: agy models' }),
  ]),
});

/** The allowance of `agent`'s plan that `model` uses, or null for an AI with one allowance. No model: its first. */
export function allowanceOf(agent, model) {
  const list = ALLOWANCES[agent];
  if (!list) return null;
  const m = String(model ?? '').trim().toLowerCase();
  return (m && list.find((a) => a.test(m))) || list[0];
}

/** Why `model` can't be `agent`'s whenOut model, or null. */
export function whenOutProblem(agent, model) {
  const list = ALLOWANCES[agent];
  if (!list || list.length < 2) return `Only ${Object.keys(ALLOWANCES).join(', ')} has a second allowance in its plan, so whenOut can't be set for ${agent}.`;
  const m = String(model ?? '').trim().toLowerCase();
  if (!m || !ID.test(m)) return `Give ${agent}'s whenOut a model name.`;
  const later = list.slice(1).find((a) => a.test(m));
  if (!later) return `${agent}'s whenOut must be ${list.slice(1).map((a) => a.what).join(', or ')}, not "${model}".`;
  return null;
}

/** Why `model` can't be used for `agent`'s hub jobs, or null. */
export function modelProblem(agent, model) {
  const m = String(model ?? '').trim();
  if (!m) return `Give ${agent} a model name.`;
  if (agent === 'claude' && /fable|\[1m\]/i.test(m)) {
    return `"${m}" can use paid usage credits instead of the Claude plan's own usage, so the hub doesn't use it. Use ${OWN_COMPANY.claude.what}.`;
  }
  const rule = OWN_COMPANY[agent];
  if (!rule) return `"${agent}" isn't an AI the hub runs (${RUNNER_ORDER.join(', ')}).`;
  if (!ID.test(m.toLowerCase()) && agent !== 'claude') return `"${m}" isn't a model name.`;
  if (!rule.test(m) && ALLOWANCES[agent]?.slice(1).some((a) => a.test(m.toLowerCase()))) {
    return `"${m}" comes from ${agent}'s second allowance. Set it as the model for when the ${ALLOWANCES[agent][0].label} allowance is used up: hub model set ${agent} ${m} --when-out`;
  }
  if (!rule.test(m)) {
    return `${agent} jobs use only ${agent === 'claude' ? 'Anthropic' : agent === 'codex' ? 'OpenAI' : agent === 'antigravity' ? 'Google' : agent === 'grok' ? 'xAI' : 'Meta'} models, so that a different AI's review is really a different company's: give ${rule.what}, not "${m}".`;
  }
  return null;
}

function parseEffort(agent, raw) {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!EFFORTS[agent].includes(e)) throw new HubError(`${agent}'s effort must be one of ${EFFORTS[agent].join(', ')}, not ${JSON.stringify(raw)}.`);
  return e;
}

/** One choice: "<model>" or { model?, effort? } (at least one of them). */
function parseChoice(agent, raw, where) {
  const value = typeof raw === 'string' ? { model: raw } : raw;
  if (!isPlainObject(value)) throw new HubError(`${where} must be a model name or {"model": "...", "effort": "..."}.`);
  const out = {};
  const step = where.includes('steps');
  for (const key of Object.keys(value)) {
    if (!['model', 'effort', ...(step ? [] : ['steps', 'whenOut'])].includes(key)) throw new HubError(`${where} has "${key}"; use model, effort${step ? '' : ', steps and whenOut'}.`);
  }
  if (value.model !== undefined && value.model !== null && value.model !== 'default') {
    const problem = modelProblem(agent, value.model);
    if (problem) throw new HubError(problem);
    out.model = String(value.model).trim();
  }
  if (value.effort !== undefined && value.effort !== null && value.effort !== 'default') out.effort = parseEffort(agent, value.effort);
  if (!step && value.whenOut !== undefined && value.whenOut !== null && value.whenOut !== 'default') {
    const problem = whenOutProblem(agent, value.whenOut);
    if (problem) throw new HubError(problem);
    out.whenOut = String(value.whenOut).trim().toLowerCase();
  }
  return out;
}

/** Checks models.perAi. AIs and steps not listed keep the defaults. */
export function parseModels(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { throw new HubError('models.perAi must be an object of AIs to models, e.g. {"claude": {"model": "sonnet", "steps": {"review": "opus"}}}.'); }
  }
  if (!isPlainObject(value)) throw new HubError('models.perAi must be an object of AIs to models, e.g. {"claude": {"model": "sonnet", "steps": {"review": "opus"}}}.');
  const out = {};
  for (const [name, choice] of Object.entries(value)) {
    const agent = String(name).trim().toLowerCase();
    if (!RUNNER_ORDER.includes(agent)) throw new HubError(`models.perAi names "${name}", which isn't an AI the hub runs (${RUNNER_ORDER.join(', ')}).`);
    const base = parseChoice(agent, choice, `models.perAi.${agent}`);
    if (isPlainObject(choice) && choice.steps !== undefined) {
      if (!isPlainObject(choice.steps)) throw new HubError(`models.perAi.${agent}.steps must be an object of steps to models, e.g. {"review": "opus"}.`);
      const steps = {};
      for (const [s, c] of Object.entries(choice.steps)) {
        const step = roleStep(s);
        if (isPlainObject(c) && c.steps !== undefined) throw new HubError(`models.perAi.${agent}.steps.${step} can't have steps of its own.`);
        const parsed = parseChoice(agent, c, `models.perAi.${agent}.steps.${step}`);
        if (Object.keys(parsed).length) steps[step] = parsed;
      }
      if (Object.keys(steps).length) base.steps = steps;
    }
    if (Object.keys(base).length) out[agent] = base;
  }
  return out;
}

export function parseWhenLimited(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!WHEN_LIMITED.includes(v)) throw new HubError(`models.whenLimited must be "next-ai" or "wait", not ${JSON.stringify(raw)}.`);
  return v;
}

/** Checks a new value of a models.* setting (name: perAi or whenLimited). */
export function parseModelSetting(name, raw) {
  if (name === 'perAi') return parseModels(raw);
  if (name === 'whenLimited') return parseWhenLimited(raw);
  throw new HubError(`There's no setting models.${name}.`);
}

/**
 * The models in effect: models.perAi as saved (the defaults apply where it says nothing) and
 * models.whenLimited. A broken value falls back to the default, with a diagnostic, so jobs never stop on it.
 */
export function modelsSettings(config) {
  const section = isPlainObject(config?.models) ? config.models : {};
  const diagnostics = [];
  let perAi = {};
  if (section.perAi !== undefined && section.perAi !== null) {
    try {
      perAi = parseModels(section.perAi);
    } catch (e) {
      diagnostics.push({ path: 'models.perAi', key: 'models.perAi', agent: null, message: `${e.message} Using the default models.`, fix: 'hub config unset models.perAi' });
    }
  }
  let whenLimited = DEFAULT_WHEN_LIMITED;
  if (section.whenLimited !== undefined && section.whenLimited !== null) {
    try {
      whenLimited = parseWhenLimited(section.whenLimited);
    } catch (e) {
      diagnostics.push({ path: 'models.whenLimited', key: 'models.whenLimited', agent: null, message: `${e.message} Moving to the next AI (the default).`, fix: 'hub config unset models.whenLimited' });
    }
  }
  return { perAi, whenLimited, diagnostics };
}

/**
 * The model and effort for one of `agent`'s jobs at `step`: the step's own choice, else the AI's,
 * else the default. null means the tool's own default (no flag is passed).
 */
export function modelFor(agent, step, config) {
  const { perAi } = modelsSettings(config);
  const mine = perAi[agent] || {};
  const atStep = (step && mine.steps?.[step]) || {};
  const fallback = DEFAULT_MODELS[agent] || {};
  let model = atStep.model ?? mine.model ?? fallback.model ?? null;
  if (agent === 'grok' && !model) model = grokModelFor(config);
  const effort = atStep.effort ?? mine.effort ?? fallback.effort ?? null;
  return { model, effort };
}

/**
 * `agent`'s whenOut model (models.perAi.<ai>.whenOut), its allowance and that model's company,
 * or null when none is set.
 */
export function whenOutModel(agent, config) {
  const model = modelsSettings(config).perAi[agent]?.whenOut;
  if (!model || whenOutProblem(agent, model)) return null;
  const allowance = allowanceOf(agent, model);
  return { model, allowance: allowance.id, vendor: allowance.vendor };
}

/**
 * The model and effort for a job on `task` of `kind` (work, rework, review, ...). A job that dispatch
 * started on the AI's second allowance carries that model on its run (run.model); its name carries
 * its effort level (claude-opus-5-5-high), so no effort is passed with it.
 */
export function jobModel(agent, task, kind, config) {
  const run = task?.run;
  if (run?.agent === agent && run.model && !whenOutProblem(agent, run.model)) return { model: run.model, effort: null };
  return modelFor(agent, jobStep(task || {}, kind), config);
}

/**
 * Every model `agent`'s jobs can use: its own choice (else its default, such as Grok's
 * agents.grok.model) and each step's. For the job guard and the model-list check.
 */
export function chosenModels(agent, config) {
  const mine = modelsSettings(config).perAi[agent] || {};
  const list = [modelFor(agent, null, config).model, ...Object.values(mine.steps || {}).map((c) => c.model), mine.whenOut].filter(Boolean);
  return [...new Set(list)];
}

/** "claude: opus, high effort; review: ..." for one AI, as hub model list shows it. */
export function formatModel(agent, config) {
  const mine = modelsSettings(config).perAi[agent] || {};
  const base = modelFor(agent, null, config);
  const text = (c) => `${c.model || 'the tool\'s own default'}${c.effort ? `, ${c.effort} effort` : ''}`;
  const steps = Object.entries(mine.steps || {}).map(([step]) => `${step}: ${text(modelFor(agent, step, config))}`);
  const out = whenOutModel(agent, config);
  const second = out ? [`when its ${ALLOWANCES[agent][0].label} allowance is used up: ${out.model} (from its ${ALLOWANCES[agent].find((a) => a.id === out.allowance).label} allowance; reviewed as ${out.vendor === 'anthropic' ? 'Anthropic' : out.vendor}'s work)`] : [];
  return [text(base), ...steps, ...second].join('; ');
}

/** Parses each tool's own model list (its output); null when it can't be read. */
export const MODEL_LISTS = Object.freeze({
  codex: {
    command: ['codex', 'debug', 'models'],
    parse: (out) => {
      try {
        const start = out.indexOf('{');
        const models = JSON.parse(out.slice(start)).models;
        return Array.isArray(models) ? models.filter((m) => m.visibility !== 'hide').map((m) => m.slug).filter(Boolean) : null;
      } catch { return null; }
    },
  },
  antigravity: {
    command: ['agy', 'models'],
    parse: (out) => {
      // It prints "Fetching available models..." first; each model line is "<id>\t<name>".
      const ids = out.split(/\r?\n/).filter((l) => l.includes('\t')).map((l) => l.split('\t')[0].trim()).filter((id) => /^[a-z0-9][a-z0-9.-]*$/.test(id));
      return ids.length ? ids : null;
    },
  },
  muse: {
    command: ['muse', 'exec', '--list-models'],
    parse: (out) => {
      const ids = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^muse-[a-z0-9.-]+$/.test(l));
      return ids.length ? ids : null;
    },
  },
});
