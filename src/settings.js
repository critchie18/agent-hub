import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hubDir } from './config.js';
import { HubError } from './errors.js';
import { RUNNER_ORDER } from './signin-guard.js';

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

export const SETTINGS_SCHEMA = Object.freeze(RUNNER_ORDER.map((agent) => Object.freeze({
  key: `agents.${agent}.maxParallel`,
  agent,
  type: 'integer',
  default: DEFAULT_MAX_PARALLEL,
  range: Object.freeze({ min: PARALLEL_CAP_MIN, max: PARALLEL_CAP_MAX, values: Object.freeze([1, 2]) }),
  scope: 'local',
  authorization: 'person-above-default',
  description: `Maximum concurrent Agent Hub runs for ${agent} on this computer (1 or 2; default 1).`,
  docAnchor: 'agents-ai-maxparallel',
})));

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

export function listConfigSettings(config) {
  const { caps, sources, diagnostics, errors } = parallelCapSettings(config);
  const byKey = new Map(diagnostics.filter((d) => d.key).map((d) => [d.key, d]));
  const settings = SETTINGS_SCHEMA.map((schema) => {
    const diag = byKey.get(schema.key);
    return {
      key: schema.key,
      agent: schema.agent,
      type: schema.type,
      value: caps[schema.agent],
      default: schema.default,
      range: schema.range,
      source: sources[schema.agent],
      scope: schema.scope,
      authorization: schema.authorization,
      description: schema.description,
      docAnchor: schema.docAnchor,
      ...(diag ? { warning: diag.message } : {}),
    };
  });
  return { settings, diagnostics, warnings: errors };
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

function writeBackupAndConfig({ dir, file, existed, raw, nextData, auditEntry }) {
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

export function setConfigSetting(key, rawValue, { ctx = {}, values = {}, env = process.env, now = new Date(), dir = hubDir() } = {}) {
  const schema = resolveSchemaEntry(key);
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
