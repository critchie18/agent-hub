import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hubDir, refuseBrokeredConfigWrite } from './config.js';
import { HubError } from './errors.js';
import { RUNNER_ORDER } from './signin-guard.js';
import { DEFAULT_AGENT_KINDS, JOB_KINDS, agentKindsSettings, parseKinds } from './agent-kinds.js';
import { DEFAULT_GUARD, GUARD_HIDDEN_MODES, GUARD_SECRET_MODES } from './guard.js';
import { brokerSocketSetting, personSettings, runAsSetting, shareDirSetting } from './jobs.js';
import {
  DEFAULT_CLOUD_BUILD_LABELS,
  DEFAULT_CLOUD_BUILD_VENDORS,
  DEFAULT_PHASES_BY_SIZE,
  DEFAULT_PILOT,
  DEFAULT_REVIEW,
  DEFAULT_ROUTE,
  WORKFLOW_PHASES,
  phaseSettings,
  pilotSettings,
  reviewSettings,
  routeSettings,
  validatePhasesBySize,
} from './workflow.js';

/**
 * Canonical per-AI concurrency settings (AH-0164, AH-0222) and compatible settings registry hooks
 * for AH-0194 (hub config, docs/settings.md) and AH-0197 (docs/rules.md).
 * AH-0177 reuses `agents.<ai>.maxParallel` and `parallelCapSettings` for shared accounting.
 */

export const PARALLEL_CAP_MIN = 1;
export const PARALLEL_CAP_MAX = 2;
export const DEFAULT_MAX_PARALLEL = 1;
export const PARALLEL_CAPS_LABEL = 'Configured per-AI parallel run caps (agents.<ai>.maxParallel)';

const RUNNER_SET = new Set(RUNNER_ORDER);
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const PARALLEL_SCHEMA = RUNNER_ORDER.map((agent) => Object.freeze({
  key: `agents.${agent}.maxParallel`,
  agent,
  type: 'integer',
  default: DEFAULT_MAX_PARALLEL,
  range: Object.freeze({ min: PARALLEL_CAP_MIN, max: PARALLEL_CAP_MAX, values: Object.freeze([1, 2]) }),
  scope: 'local',
  authorization: 'person-above-default',
  description: `Maximum concurrent Agent Hub runs for ${agent} on this computer (1 or 2; default 1).`,
  docAnchor: 'agents-ai-maxparallel',
}));

// AH-0191: the kinds of job each AI may take. Narrowing is open to anyone; giving an AI a kind of
// job it doesn't have now (or unsetting back to a wider default) is for a person at a terminal.
const KINDS_SCHEMA = RUNNER_ORDER.map((agent) => Object.freeze({
  key: `agents.${agent}.kinds`,
  path: Object.freeze(['agents', agent, 'kinds']),
  agent,
  type: 'kinds',
  default: DEFAULT_AGENT_KINDS[agent],
  range: Object.freeze({ values: JOB_KINDS }),
  scope: 'local',
  authorization: 'person-to-widen',
  description: `The kinds of job the hub gives ${agent} (${JOB_KINDS.join(', ')}; default ${DEFAULT_AGENT_KINDS[agent].join(', ')}).`,
  docAnchor: 'agents-ai-kinds',
}));

// AH-0115: the write-time guard for secrets and hidden text (src/guard.js). Turning a check off
// needs a person in an interactive terminal; tightening it or restoring the default doesn't.
const GUARD_SCHEMA = [
  {
    key: 'guard.secrets', path: ['guard', 'secrets'], type: 'enum', default: DEFAULT_GUARD.secrets,
    range: Object.freeze({ values: Object.freeze([...GUARD_SECRET_MODES]) }),
    description: 'What hub does with text that looks like a credential before storing or posting it: refuse, redact, or off.',
    docAnchor: 'guardsecrets',
  },
  {
    key: 'guard.hiddenText', path: ['guard', 'hiddenText'], type: 'enum', default: DEFAULT_GUARD.hiddenText,
    range: Object.freeze({ values: Object.freeze([...GUARD_HIDDEN_MODES]) }),
    description: 'What hub does with zero-width, bidirectional and other hidden text before storing or posting it: refuse, strip, or off.',
    docAnchor: 'guardhiddentext',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local', authorization: 'person-to-turn-off' }));

// AH-0252: size-based phases, cloud-build routing, cross-vendor and GitHub PR review gate, and pilot metrics.
const WORKFLOW_SCHEMA = [
  {
    key: 'phases.bySize', path: ['phases', 'bySize'], type: 'object', default: DEFAULT_PHASES_BY_SIZE,
    range: Object.freeze({ phases: WORKFLOW_PHASES }),
    authorization: 'any',
    description: 'Phase lists per task size (e.g. {"small":["dev","review"],"large":["planning","dev","review"]}). Empty by default (uses standard phases).',
    docAnchor: 'phasesbysize',
  },
  {
    key: 'route.cloudBuild', path: ['route', 'cloudBuild'], type: 'boolean', default: DEFAULT_ROUTE.cloudBuild,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    authorization: 'any',
    description: 'Track-only cloud-build route for tasks marked cloud-build: links PR and records metrics without local dispatch (default false).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'route.cloudBuildVendors', path: ['route', 'cloudBuildVendors'], type: 'list', default: DEFAULT_CLOUD_BUILD_VENDORS,
    range: Object.freeze({ nonEmpty: true }),
    authorization: 'any',
    description: 'Allowed cloud-agent builder identifiers for cloud-build tasks (default: claude-cloud, codex-cloud, grok-cloud, antigravity-remote).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'route.cloudBuildLabels', path: ['route', 'cloudBuildLabels'], type: 'list', default: DEFAULT_CLOUD_BUILD_LABELS,
    range: Object.freeze({ nonEmpty: false }),
    authorization: 'any',
    description: 'Task or issue labels that select the cloud-build route when route.cloudBuild is enabled (default: ["cloud-build"]).',
    docAnchor: 'routecloudbuild',
  },
  {
    key: 'review.crossVendor', path: ['review', 'crossVendor'], type: 'boolean', default: DEFAULT_REVIEW.crossVendor,
    range: Object.freeze({ values: Object.freeze([true, false]) }),
    authorization: 'person-to-turn-off',
    description: 'Require a reviewer from a different vendor than the task builder (default true; stays required).',
    docAnchor: 'reviewcrossvendor',
  },
  {
    key: 'review.acceptGithubReview', path: ['review', 'acceptGithubReview'], type: 'boolean', default: DEFAULT_REVIEW.acceptGithubReview,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    // AH-0167: turning it on lets a GitHub review stand in for the hub's own review by another AI.
    authorization: 'person-to-turn-on',
    description: 'Allow a cross-vendor review on the linked GitHub PR to satisfy the review gate when merged or approved (default false).',
    docAnchor: 'reviewacceptgithubreview',
  },
  {
    key: 'pilot.metrics', path: ['pilot', 'metrics'], type: 'boolean', default: DEFAULT_PILOT.metrics,
    range: Object.freeze({ values: Object.freeze([false, true]) }),
    authorization: 'any',
    description: 'Record per-task pilot metrics (start-to-merge time, review rounds/rejections, builder, reviewer, phases, PR link, CI failures, follow-ups; default false).',
    docAnchor: 'pilotmetrics',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local' }));

// AH-0266: the server settings `install.sh --server` writes (AH-0241's separate AI account). Every
// write is person-only (never inside an AI's hub job); turning a protection off (unset runAs or
// operatorUid, or clearing them) also needs a person at an interactive terminal.
const SERVER_SCHEMA = [
  {
    key: 'jobs.runAs', path: ['jobs', 'runAs'], type: 'string', default: '',
    parse: (v) => runAsSetting({ jobs: { runAs: v } }), loosensWhenEmpty: true,
    description: 'The Linux user AI jobs run as (e.g. "hub-ai"); "" runs them as the user running hub (default).',
    docAnchor: 'jobsrunas',
  },
  {
    key: 'jobs.brokerSocket', path: ['jobs', 'brokerSocket'], type: 'string', default: '',
    parse: (v) => brokerSocketSetting({ jobs: { brokerSocket: v } }),
    description: 'Where the hub job broker listens (e.g. "/run/agent-hub/broker.sock"); "" for none (default).',
    docAnchor: 'jobsbrokersocket',
  },
  {
    key: 'jobs.shareDir', path: ['jobs', 'shareDir'], type: 'string', default: '',
    parse: (v) => shareDirSetting({ jobs: { shareDir: v } }),
    description: 'Folder for files an AI job running as jobs.runAs must read, such as review packets (e.g. "/srv/agent-hub/share"); "" for none (default).',
    docAnchor: 'jobssharedir',
  },
  {
    key: 'person.operatorUid', path: ['person', 'operatorUid'], type: 'uid', default: null,
    parse: (v) => personSettings({ person: { operatorUid: v } }).operatorUid, loosensWhenEmpty: true,
    description: 'The operator\'s user ID; person-only commands are refused for any other user (default null, no check).',
    docAnchor: 'personoperatoruid',
  },
].map((entry) => Object.freeze({ ...entry, agent: null, scope: 'local', authorization: 'person' }));

export const SETTINGS_SCHEMA = Object.freeze([...PARALLEL_SCHEMA, ...KINDS_SCHEMA, ...GUARD_SCHEMA, ...WORKFLOW_SCHEMA, ...SERVER_SCHEMA]);

export const SETTINGS_BY_KEY = new Map(SETTINGS_SCHEMA.map((entry) => [entry.key, entry]));

export const RULES_REGISTER = Object.freeze([
  Object.freeze({
    id: 'per-ai-parallel-cap',
    rule: 'At most agents.<ai>.maxParallel concurrent Hub-started runs per AI on this computer (default 1, maximum 2)',
    why: 'Honors vendor subscription terms (ordinary individual usage and no session splitting to evade limits) and prevents runaway background fan-out.',
    settingKey: 'agents.<ai>.maxParallel',
    cli: 'hub config get|set|unset agents.<ai>.maxParallel',
    enforcedIn: ['src/settings.js', 'src/jobs.js', 'src/dispatch.js', 'src/supervisor.js', 'src/cli.js', 'src/doctor.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (AH-0164)',
  }),
  Object.freeze({
    id: 'write-time-guard',
    rule: 'Text is checked for credentials and hidden text before it is stored or posted to GitHub (guard.secrets and guard.hiddenText, default refuse)',
    why: 'Hub mirrors task text, notes and handoffs to public GitHub issues and shows them to later AIs; a stored secret is published and a hidden instruction is replayed.',
    settingKey: 'guard.secrets, guard.hiddenText',
    cli: 'hub config get|set|unset guard.secrets|guard.hiddenText',
    enforcedIn: ['src/guard.js', 'src/store.js', 'src/sync.js', 'src/github.js', 'src/cli.js', 'src/settings.js'],
    testRef: 'test/guard.test.js, test/firestore.test.js (AH-0115)',
  }),
  Object.freeze({
    id: 'agent-job-kinds',
    rule: 'Each AI gets only the kinds of job in agents.<ai>.kinds (triage, research, work, rework, review); Muse Code defaults to triage and research',
    why: 'Casey\'s rule: Muse Code does issue triage and research only, and never writes, reviews or deploys code.',
    settingKey: 'agents.<ai>.kinds',
    cli: 'hub config get|set|unset agents.<ai>.kinds',
    enforcedIn: ['src/agent-kinds.js', 'src/dispatch.js', 'src/delegate.js', 'src/store.js', 'src/cli.js', 'src/settings.js'],
    testRef: 'test/unit.test.js, test/firestore.test.js (AH-0191)',
  }),
  Object.freeze({
    id: 'cross-vendor-review',
    rule: 'Reviews require a different vendor than the task builder (review.crossVendor, default true); linked GitHub PR reviews count only when review.acceptGithubReview is true, the vendor differs, and the PR is merged or approved',
    why: 'Keeps independent cross-vendor verification across both local and cloud-built tasks.',
    settingKey: 'review.crossVendor, review.acceptGithubReview',
    cli: 'hub config get|set|unset review.crossVendor|review.acceptGithubReview',
    enforcedIn: ['src/workflow.js', 'src/store.js', 'src/dispatch.js', 'src/sync.js', 'src/settings.js'],
    testRef: 'test/unit.test.js (AH-0252)',
  }),
]);

/**
 * Same person-only interactive check as `hub review-reset`: local CLI invocation with interactive
 * stdin, no `--agent`, no `HUB_AGENT`, and no MCP context.
 */
export function isInteractivePerson(ctx = {}, values = {}, env = process.env) {
  return Boolean(!ctx?.viaMcp && !values?.agent && !env?.HUB_AGENT && (ctx?.stdin ?? process.stdin)?.isTTY);
}

export function requireInteractivePerson(ctx, values, action, env = process.env) {
  if (!isInteractivePerson(ctx, values, env)) {
    throw new HubError(`A person must run ${action} in an interactive terminal.`);
  }
}

/**
 * Validates `agents.<ai>.maxParallel` across `RUNNER_ORDER` without throwing.
 * Missing caps silently default to 1. Invalid `agents`, runner objects, cap values, and unknown
 * runner keys produce diagnostics while affected runners fall back to 1.
 */
export function parallelCapSettings(config) {
  const caps = Object.fromEntries(RUNNER_ORDER.map((agent) => [agent, DEFAULT_MAX_PARALLEL]));
  const sources = Object.fromEntries(RUNNER_ORDER.map((agent) => [agent, 'default']));
  const diagnostics = [];

  if (config === undefined || config === null) {
    return { caps, sources, diagnostics, errors: [] };
  }
  if (!isPlainObject(config)) {
    diagnostics.push({
      path: 'config',
      key: 'config',
      agent: null,
      message: '~/.agent-hub/config.json must contain a JSON object; using default maxParallel (1) for all runners',
      fix: 'replace ~/.agent-hub/config.json with a valid JSON object',
    });
    return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
  }

  const agents = config.agents;
  if (agents === undefined) {
    return { caps, sources, diagnostics, errors: [] };
  }
  if (!isPlainObject(agents)) {
    diagnostics.push({
      path: 'agents',
      key: 'agents',
      agent: null,
      message: 'agents in ~/.agent-hub/config.json must be an object; using default maxParallel (1) for all runners',
      fix: 'edit "agents" in ~/.agent-hub/config.json to be an object',
    });
    return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
  }

  for (const key of Object.keys(agents)) {
    if (!RUNNER_SET.has(key)) {
      diagnostics.push({
        path: `agents.${key}`,
        key: `agents.${key}`,
        agent: key,
        message: `agents.${key} in ~/.agent-hub/config.json is not a runnable AI (runnable: ${RUNNER_ORDER.join(', ')}); ignored`,
        fix: `remove agents.${key} from ~/.agent-hub/config.json`,
      });
    }
  }

  for (const agent of RUNNER_ORDER) {
    if (!Object.hasOwn(agents, agent) || agents[agent] === undefined) continue;
    const entry = agents[agent];
    if (!isPlainObject(entry)) {
      diagnostics.push({
        path: `agents.${agent}`,
        key: `agents.${agent}.maxParallel`,
        agent,
        message: `agents.${agent} in ~/.agent-hub/config.json must be an object; using default maxParallel (1) for ${agent}`,
        fix: `edit agents.${agent} in ~/.agent-hub/config.json to be an object`,
      });
      continue;
    }
    if (!Object.hasOwn(entry, 'maxParallel') || entry.maxParallel === undefined) continue;
    const val = entry.maxParallel;
    if (Number.isInteger(val) && val >= PARALLEL_CAP_MIN && val <= PARALLEL_CAP_MAX) {
      caps[agent] = val;
      sources[agent] = 'custom';
    } else {
      diagnostics.push({
        path: `agents.${agent}.maxParallel`,
        key: `agents.${agent}.maxParallel`,
        agent,
        message: `agents.${agent}.maxParallel in ~/.agent-hub/config.json must be the integer 1 or 2 (got ${JSON.stringify(val)}); using default 1`,
        fix: `hub config unset agents.${agent}.maxParallel`,
      });
    }
  }

  return { caps, sources, diagnostics, errors: diagnostics.map((d) => d.message) };
}

export function formatParallelCaps(config) {
  const { caps, sources } = parallelCapSettings(config);
  return RUNNER_ORDER.map((agent) => `  ${agent} | maxParallel ${caps[agent]} (${sources[agent]})`);
}

function resolveSchemaEntry(key) {
  const normalized = String(key || '').trim();
  const entry = SETTINGS_BY_KEY.get(normalized);
  if (!entry) {
    throw new HubError(`Unknown setting "${key}". Supported keys: ${SETTINGS_SCHEMA.map((s) => s.key).join(', ')}.`);
  }
  return entry;
}

/** The value of one path-based setting, its source, and a diagnostic when invalid (the default is used). */
function pathSettingValue(schema, config) {
  if (schema.type === 'kinds') {
    const r = agentKindsSettings(config);
    const diagnostic = r.diagnostics.find((d) => d.agent === schema.agent);
    return { value: r.kinds[schema.agent], source: r.sources[schema.agent], ...(diagnostic && { diagnostic }) };
  }
  const [group, name] = schema.path;
  const section = isPlainObject(config) ? config[group] : undefined;
  if (section !== undefined && section !== null && !isPlainObject(section)) {
    return {
      value: schema.default,
      source: 'default',
      diagnostic: {
        path: group, key: schema.key, agent: null,
        message: `${group} in ~/.agent-hub/config.json must be an object; using the default ${schema.key} (${JSON.stringify(schema.default)})`,
        fix: `edit "${group}" in ~/.agent-hub/config.json to be an object`,
      },
    };
  }
  if (schema.parse) {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    try {
      return { value: schema.parse(raw), source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${JSON.stringify(schema.default)}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (schema.type === 'enum') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    if (schema.range.values.includes(raw)) return { value: raw, source: 'custom' };
    return {
      value: schema.default,
      source: 'default',
      diagnostic: {
        path: schema.key, key: schema.key, agent: null,
        message: `${schema.key} in ~/.agent-hub/config.json must be ${schema.range.values.map((v) => `"${v}"`).join(', ')} (got ${JSON.stringify(raw)}); using the default "${schema.default}"`,
        fix: `hub config unset ${schema.key}`,
      },
    };
  }
  if (schema.key === 'phases.bySize') {
    const raw = section?.bySize;
    if (raw === undefined || raw === null) return { value: {}, source: 'default' };
    try {
      return { value: phaseSettings({ phases: { bySize: raw } }).bySize, source: 'custom' };
    } catch (e) {
      return { value: {}, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using default phases.`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (group === 'route') {
    const nested = isPlainObject(section?.cloudBuild) ? section.cloudBuild : null;
    const raw = name === 'cloudBuild'
      ? (nested ? nested.enabled : section?.cloudBuild)
      : name === 'cloudBuildVendors'
        ? (nested && nested.allowedVendors !== undefined ? nested.allowedVendors : section?.cloudBuildVendors)
        : (nested && nested.labels !== undefined ? nested.labels : section?.cloudBuildLabels);
    if (raw === undefined || raw === null) {
      return { value: Array.isArray(schema.default) ? [...schema.default] : schema.default, source: 'default' };
    }
    try {
      const parsed = routeSettings({ route: section });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return {
        value: Array.isArray(schema.default) ? [...schema.default] : schema.default,
        source: 'default',
        diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default.`, fix: `hub config unset ${schema.key}` },
      };
    }
  }
  if (group === 'review') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    try {
      const parsed = reviewSettings({ review: { [name]: raw } });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${schema.default}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  if (group === 'pilot') {
    const raw = section?.[name];
    if (raw === undefined || raw === null) return { value: schema.default, source: 'default' };
    try {
      const parsed = pilotSettings({ pilot: { [name]: raw } });
      return { value: parsed[name], source: 'custom' };
    } catch (e) {
      return { value: schema.default, source: 'default', diagnostic: { path: schema.key, key: schema.key, agent: null, message: `${e.message} Using the default (${schema.default}).`, fix: `hub config unset ${schema.key}` } };
    }
  }
  return { value: schema.default, source: 'default' };
}

export function listConfigSettings(config) {
  const parallel = parallelCapSettings(config);
  const { caps, sources } = parallel;
  const diagnostics = [...parallel.diagnostics];
  const pathSchemas = [...KINDS_SCHEMA, ...GUARD_SCHEMA, ...WORKFLOW_SCHEMA, ...SERVER_SCHEMA];
  const pathValues = new Map(pathSchemas.map((schema) => [schema.key, pathSettingValue(schema, config)]));
  for (const row of pathValues.values()) if (row.diagnostic) diagnostics.push(row.diagnostic);
  const byKey = new Map(diagnostics.filter((d) => d.key).map((d) => [d.key, d]));
  const settings = SETTINGS_SCHEMA.map((schema) => {
    const diag = byKey.get(schema.key);
    const resolved = pathValues.get(schema.key);
    return {
      key: schema.key,
      agent: schema.agent,
      type: schema.type,
      value: resolved ? resolved.value : caps[schema.agent],
      default: schema.default,
      range: schema.range,
      source: resolved ? resolved.source : sources[schema.agent],
      scope: schema.scope,
      authorization: schema.authorization,
      description: schema.description,
      docAnchor: schema.docAnchor,
      ...(diag ? { warning: diag.message } : {}),
    };
  });
  return { settings, diagnostics, warnings: diagnostics.map((d) => d.message) };
}

export function getConfigSetting(key, config) {
  const schema = resolveSchemaEntry(key);
  const { settings } = listConfigSettings(config);
  return settings.find((row) => row.key === schema.key);
}

function readConfigForWrite(file) {
  if (!fs.existsSync(file)) return { existed: false, raw: null, data: {} };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new HubError(`Couldn't read ${file}: ${e.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new HubError(`${file} is not valid JSON (${e.message}); fix it before running hub config.`);
  }
  if (!isPlainObject(parsed)) {
    throw new HubError(`${file} must contain a JSON object; fix it before running hub config.`);
  }
  return { existed: true, raw, data: parsed };
}

function parseParallelCapInput(key, rawValue) {
  if (typeof rawValue === 'number') {
    if (Number.isInteger(rawValue) && rawValue >= PARALLEL_CAP_MIN && rawValue <= PARALLEL_CAP_MAX) return rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (/^(1|2)$/.test(trimmed)) return Number(trimmed);
  }
  throw new HubError(`${key} must be the integer 1 or 2 (default 1), not ${JSON.stringify(rawValue)}.`);
}

function parseBooleanInput(key, defaultVal, rawValue) {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'string') {
    const s = rawValue.trim().toLowerCase();
    if (s === 'true' || s === 'on') return true;
    if (s === 'false' || s === 'off') return false;
  }
  throw new HubError(`${key} must be true or false (default ${defaultVal}), not ${JSON.stringify(rawValue)}.`);
}

function parseListInput(key, rawValue, { nonEmpty = false } = {}) {
  let arr;
  if (Array.isArray(rawValue)) {
    arr = rawValue;
  } else if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    if (trimmed.startsWith('[')) {
      try {
        arr = JSON.parse(trimmed);
      } catch (e) {
        throw new HubError(`${key} must be a JSON array or comma-separated list (${e.message}).`);
      }
    } else {
      arr = trimmed ? trimmed.split(',').map((s) => s.trim()) : [];
    }
  } else {
    throw new HubError(`${key} must be a list of names, not ${JSON.stringify(rawValue)}.`);
  }
  if (!Array.isArray(arr) || arr.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new HubError(`${key} must be a list of non-empty names.`);
  }
  const list = [...new Set(arr.map((item) => item.trim().toLowerCase()))];
  if (nonEmpty && !list.length) throw new HubError(`${key} must contain at least one entry.`);
  return list;
}

function parseObjectInput(key, rawValue) {
  let obj = rawValue;
  if (typeof rawValue === 'string') {
    try {
      obj = JSON.parse(rawValue);
    } catch (e) {
      throw new HubError(`${key} must be a valid JSON object (${e.message}).`);
    }
  }
  return validatePhasesBySize(obj, key);
}

function writeBackupAndConfig({ dir, file, existed, raw, nextData, auditEntry }) {
  refuseBrokeredConfigWrite();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupsDir = path.join(dir, 'backups');
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const stamp = auditEntry.at.replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const backupPath = path.join(backupsDir, `config-${stamp}-${suffix}.json`);
  fs.writeFileSync(backupPath, existed ? raw : '{}\n', { mode: 0o600, flag: 'wx' });

  const tmpFile = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(nextData, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpFile, file);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }

  const auditPath = path.join(dir, 'config-audit.jsonl');
  const record = { ...auditEntry, backup: backupPath };
  fs.appendFileSync(auditPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return { backupPath, auditPath };
}

function writePathSetting(schema, nextValue, action, { ctx, values, env, now, dir }) {
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  const [group, name] = schema.path;
  if (data[group] !== undefined && data[group] !== null && !isPlainObject(data[group])) {
    throw new HubError(`Cannot update ${schema.key}: "${group}" in ${file} must be an object.`);
  }
  const section = data[group] ? { ...data[group] } : {};
  const previous = Object.hasOwn(section, name) ? section[name] : undefined;
  if (nextValue === undefined) {
    delete section[name];
    if (group === 'route' && isPlainObject(section.cloudBuild)) {
      const cb = { ...section.cloudBuild };
      if (name === 'cloudBuildVendors') delete cb.allowedVendors;
      if (name === 'cloudBuildLabels') delete cb.labels;
      section.cloudBuild = cb;
    }
  } else if (schema.key === 'route.cloudBuild' && isPlainObject(section.cloudBuild)) {
    section.cloudBuild = { ...section.cloudBuild, enabled: nextValue };
  } else {
    section[name] = nextValue;
    if (group === 'route' && isPlainObject(section.cloudBuild)) {
      const cb = { ...section.cloudBuild };
      if (name === 'cloudBuildVendors') delete cb.allowedVendors;
      if (name === 'cloudBuildLabels') delete cb.labels;
      section.cloudBuild = cb;
    }
  }
  const nextData = { ...data };
  if (Object.keys(section).length) nextData[group] = section;
  else delete nextData[group];
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir, file, existed, raw, nextData,
    auditEntry: {
      at: now.toISOString(), actor: values?.agent || env?.HUB_AGENT || 'user', viaMcp: Boolean(ctx?.viaMcp),
      action, key: schema.key, previous: previous === undefined ? null : previous, value: nextValue ?? schema.default, existed,
    },
  });
  return {
    key: schema.key, agent: null, value: nextValue ?? schema.default, default: schema.default,
    previous: previous === undefined ? schema.default : previous, source: nextValue === undefined ? 'default' : 'custom',
    backup: backupPath, audit: auditPath,
  };
}

/** AH-0266: server settings are person-only; clearing a protection also needs an interactive terminal. */
function checkServerWrite(schema, value, options) {
  if (schema.authorization !== 'person') return;
  const what = `hub config ${value === undefined ? 'unset' : 'set'} ${schema.key}`;
  if (schema.loosensWhenEmpty && (value === undefined || value === '' || value === null)) {
    requireInteractivePerson(options.ctx, options.values, what, options.env);
  }
  options.ctx?.personCheck?.(what);
  // Not from an AI, however it runs: not through MCP and not under an AI's name (--agent, HUB_AGENT).
  // The installer runs these as the person, without a terminal, so a terminal isn't required.
  const env = options.env || process.env;
  if (options.ctx?.viaMcp || options.values?.agent || env.HUB_AGENT) {
    throw new HubError(`${what} is for the person who runs this computer, not an AI. Run it yourself, without --agent.`);
  }
  // person.operatorUid names you: setting someone else's uid would lock you out of person-only commands.
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  if (schema.key === 'person.operatorUid' && value !== undefined && value !== null && me !== null && value !== me) {
    throw new HubError(`person.operatorUid must be your own uid (${me}), not ${value}: it's how hub knows the person at this computer.`);
  }
}

function parseServerInput(schema, rawValue) {
  let v = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
  if (schema.type === 'uid' && typeof v === 'string') {
    if (v === '' || v === 'null') v = null;
    else if (/^\d+$/.test(v)) v = Number(v);
  }
  return schema.parse(v);
}

/** AH-0191: agents.<ai>.kinds (set, or unset with value undefined). Widening needs a person. */
function writeKindsSetting(schema, value, action, { ctx, values, env, now, dir }) {
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  const current = agentKindsSettings(data).kinds[schema.agent];
  const next = value ?? [...schema.default];
  const added = next.filter((k) => !current.includes(k));
  if (added.length) {
    const what = `hub config ${action} ${schema.key}${action === 'set' ? ` ${next.join(',')}` : ''} (adds ${added.join(', ')})`;
    requireInteractivePerson(ctx, values, what, env);
    ctx?.personCheck?.(what);
  }
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const agents = data.agents ? { ...data.agents } : {};
  if (agents[schema.agent] !== undefined && !isPlainObject(agents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const entry = agents[schema.agent] ? { ...agents[schema.agent] } : {};
  const previous = Object.hasOwn(entry, 'kinds') ? entry.kinds : undefined;
  if (value === undefined) delete entry.kinds;
  else entry.kinds = value;
  if (Object.keys(entry).length) agents[schema.agent] = entry;
  else delete agents[schema.agent];
  const nextData = { ...data };
  if (Object.keys(agents).length) nextData.agents = agents;
  else delete nextData.agents;
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir, file, existed, raw, nextData,
    auditEntry: {
      at: now.toISOString(), actor: values?.agent || env?.HUB_AGENT || 'user', viaMcp: Boolean(ctx?.viaMcp),
      action, key: schema.key, previous: previous === undefined ? null : previous, value: next, existed,
    },
  });
  return {
    key: schema.key, agent: schema.agent, value: next, default: schema.default,
    previous: previous === undefined ? [...schema.default] : previous, source: value === undefined ? 'default' : 'custom',
    backup: backupPath, audit: auditPath,
  };
}

function setPathSetting(schema, rawValue, options) {
  let value;
  if (schema.type === 'kinds') return writeKindsSetting(schema, parseKinds(schema.key, rawValue), 'set', options);
  if (schema.parse) {
    value = parseServerInput(schema, rawValue);
    checkServerWrite(schema, value, options);
  } else if (schema.type === 'enum') {
    value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    if (!schema.range.values.includes(value)) {
      throw new HubError(`${schema.key} must be ${schema.range.values.map((v) => `"${v}"`).join(', ')} (default "${schema.default}"), not ${JSON.stringify(rawValue)}.`);
    }
    if (schema.authorization === 'person-to-turn-off' && value === 'off') {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} off`, options.env);
    }
  } else if (schema.type === 'boolean') {
    value = parseBooleanInput(schema.key, schema.default, rawValue);
    if (schema.authorization === 'person-to-turn-off' && value === false) {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} false`, options.env);
    }
    if (schema.authorization === 'person-to-turn-on' && value === true) {
      requireInteractivePerson(options.ctx, options.values, `hub config set ${schema.key} true`, options.env);
      options.ctx?.personCheck?.(`hub config set ${schema.key} true`);
    }
  } else if (schema.type === 'list') {
    value = parseListInput(schema.key, rawValue, schema.range);
  } else if (schema.type === 'object') {
    value = parseObjectInput(schema.key, rawValue);
  } else {
    throw new HubError(`Unsupported setting type "${schema.type}" for ${schema.key}.`);
  }
  return writePathSetting(schema, value, 'set', options);
}

export function setConfigSetting(key, rawValue, { ctx = {}, values = {}, env = process.env, now = new Date(), dir = hubDir() } = {}) {
  const schema = resolveSchemaEntry(key);
  if (schema.path) return setPathSetting(schema, rawValue, { ctx, values, env, now, dir });
  const parsed = parseParallelCapInput(schema.key, rawValue);
  if (parsed > DEFAULT_MAX_PARALLEL) {
    requireInteractivePerson(ctx, values, `hub config set ${schema.key} ${parsed}`, env);
    ctx?.personCheck?.(`hub config set ${schema.key} ${parsed}`); // AH-0232: not inside an AI's hub job
  }
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const currentAgents = data.agents ? { ...data.agents } : {};
  if (currentAgents[schema.agent] !== undefined && !isPlainObject(currentAgents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const previousRunner = currentAgents[schema.agent] ? { ...currentAgents[schema.agent] } : {};
  const previous = Object.hasOwn(previousRunner, 'maxParallel') ? previousRunner.maxParallel : undefined;
  const nextData = {
    ...data,
    agents: {
      ...currentAgents,
      [schema.agent]: {
        ...previousRunner,
        maxParallel: parsed,
      },
    },
  };
  const actor = values?.agent || env?.HUB_AGENT || 'user';
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir,
    file,
    existed,
    raw,
    nextData,
    auditEntry: {
      at: now.toISOString(),
      actor,
      viaMcp: Boolean(ctx?.viaMcp),
      action: 'set',
      key: schema.key,
      previous: previous === undefined ? null : previous,
      value: parsed,
      existed,
    },
  });
  return {
    key: schema.key,
    agent: schema.agent,
    value: parsed,
    default: schema.default,
    previous: previous === undefined ? schema.default : previous,
    source: 'custom',
    backup: backupPath,
    audit: auditPath,
  };
}

export function unsetConfigSetting(key, { ctx = {}, values = {}, env = process.env, now = new Date(), dir = hubDir() } = {}) {
  const schema = resolveSchemaEntry(key);
  if (schema.type === 'kinds') return writeKindsSetting(schema, undefined, 'unset', { ctx, values, env, now, dir });
  if (schema.path) {
    checkServerWrite(schema, undefined, { ctx, values, env });
    return writePathSetting(schema, undefined, 'unset', { ctx, values, env, now, dir });
  }
  const file = path.join(dir, 'config.json');
  const { existed, raw, data } = readConfigForWrite(file);
  if (data.agents !== undefined && !isPlainObject(data.agents)) {
    throw new HubError(`Cannot update ${schema.key}: "agents" in ${file} must be an object.`);
  }
  const currentAgents = data.agents ? { ...data.agents } : {};
  if (currentAgents[schema.agent] !== undefined && !isPlainObject(currentAgents[schema.agent])) {
    throw new HubError(`Cannot update ${schema.key}: "agents.${schema.agent}" in ${file} must be an object.`);
  }
  const previousRunner = currentAgents[schema.agent] ? { ...currentAgents[schema.agent] } : {};
  const previous = Object.hasOwn(previousRunner, 'maxParallel') ? previousRunner.maxParallel : undefined;
  delete previousRunner.maxParallel;
  if (Object.keys(previousRunner).length) currentAgents[schema.agent] = previousRunner;
  else delete currentAgents[schema.agent];
  const nextData = { ...data };
  if (Object.keys(currentAgents).length) nextData.agents = currentAgents;
  else delete nextData.agents;

  const actor = values?.agent || env?.HUB_AGENT || 'user';
  const { backupPath, auditPath } = writeBackupAndConfig({
    dir,
    file,
    existed,
    raw,
    nextData,
    auditEntry: {
      at: now.toISOString(),
      actor,
      viaMcp: Boolean(ctx?.viaMcp),
      action: 'unset',
      key: schema.key,
      previous: previous === undefined ? null : previous,
      value: schema.default,
      existed,
    },
  });
  return {
    key: schema.key,
    agent: schema.agent,
    value: schema.default,
    default: schema.default,
    previous: previous === undefined ? schema.default : previous,
    source: 'default',
    backup: backupPath,
    audit: auditPath,
  };
}
