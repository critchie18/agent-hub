import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { grokModelsFor } from './config.js';

/**
 * Shared headless sign-in guard for Agent Hub runners (issue #63).
 *
 * Agent Hub's rule: native CLIs on each user's own subscription sign-in on each computer.
 * No API keys for subscription tools, no copied/shared auth files, and no subscription sign-ins
 * in CI or the cloud. Each runner also has an explicit per-tool unattended switch (default ON).
 */

export const RUNNER_ORDER = ['claude', 'codex', 'antigravity', 'grok', 'muse'];

/** API-key environment variables read by each CLI (all forbidden for subscription runners). */
export const API_KEY_ENVS = {
  claude: ['ANTHROPIC_API_KEY'],
  codex: ['OPENAI_API_KEY'],
  antigravity: ['GEMINI_API_KEY'],
  grok: ['XAI_API_KEY'],
  muse: ['META_API_KEY'],
};

export const ALL_API_KEY_ENVS = new Set(Object.values(API_KEY_ENVS).flat());

const CI_ENVS = [
  'CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'TRAVIS',
  'TF_BUILD', 'JENKINS_URL', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID', 'TEAMCITY_VERSION',
];

const CLOUD_ENVS = [
  'HUB_CLOUD', 'K_SERVICE', 'K_REVISION', 'CLOUD_RUN_JOB',
  'AWS_LAMBDA_FUNCTION_NAME', 'AWS_EXECUTION_ENV',
  'ECS_CONTAINER_METADATA_URI', 'ECS_CONTAINER_METADATA_URI_V4',
  'KUBERNETES_SERVICE_HOST', 'FUNCTIONS_WORKER_RUNTIME', 'WEBSITE_INSTANCE_ID',
  'CLOUD_SHELL', 'CODESPACES', 'GITPOD_WORKSPACE_ID',
];

const SYNCED_DIR_RE = /(?:^|[\\/])(dropbox|onedrive(?: - [^\\/]+)?|google\s*drive|googledrive|icloud(?:\s*drive)?|mobile documents|nextcloud|syncthing|box\s*sync)(?:[\\/]|$)/i;

const HOSTNAME_KEYS = new Set([
  'hostname', 'host_name', 'machine', 'machinename', 'machine_name',
  'computer', 'computername', 'computer_name', 'devicename', 'device_name',
  'sourcehost', 'source_host', 'originhost', 'origin_host',
]);

const MAX_AUTH_JSON_BYTES = 1024 * 1024;

function isTruthyEnv(value) {
  if (value === undefined || value === null) return false;
  const s = String(value).trim().toLowerCase();
  return Boolean(s) && s !== '0' && s !== 'false' && s !== 'no' && s !== 'off';
}

function getEnvInsensitive(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

/** Non-empty API-key env variables set for this runner (canonical names). */
export function apiKeyVarsSet(agent, env = process.env) {
  const vars = API_KEY_ENVS[agent] || [];
  return vars.filter((name) => {
    const val = getEnvInsensitive(env, name);
    return val !== undefined && val !== null && String(val).trim() !== '';
  });
}

/**
 * Per-tool "hub may start this tool unattended" switch.
 * Defaults to ON (true) for every runner, including antigravity (decision n-bhjht, 2026-12-02).
 */
export function isUnattendedAllowed(agent, config = null) {
  if (!config || typeof config !== 'object') return true;
  if (config.unattended === false) return false;
  if (config.unattended && typeof config.unattended === 'object' && Object.hasOwn(config.unattended, agent)) {
    return config.unattended[agent] !== false;
  }
  return true;
}

/**
 * Checks the unattended setting and API-key environment before probing a runner.
 */
export function runnerConfigBlock(agent, { env = process.env, config = null } = {}) {
  if (!isUnattendedAllowed(agent, config)) {
    return `hub may not start ${agent} unattended (turn on: hub agents unattended ${agent} on)`;
  }
  const keys = apiKeyVarsSet(agent, env);
  if (keys.length) {
    return `${keys.join(', ')} is set (subscription sign-in only; unset ${keys.join(' ')} to dispatch ${agent} jobs)`;
  }
  // GH-352: every model a Grok job may use (models.perAi, else agents.grok.model, else grok-4.7).
  if (agent === 'grok') return grokModelsProblem(config);
  return null;
}

const GROK_SIGN_IN_HEADERS = new Set([
  'You are logged in with grok.com.',
  'You are logged in with cursor.com.',
]);
const GROK_MODEL_ID = /^[\w./:-]+$/;
const GROK_ENTRY = /^([*-]) ([\w./:-]+)( \(default\))?$/;

/**
 * Parses `grok models`. Returns { host, defaultModel, models } for a signed-in subscription
 * listing, or null for anything else (signed out, header only, or unknown lines).
 * Accepts the grok.com and cursor.com sign-ins, blank lines, an optional "Default model:" line, and
 * the "* <model> (default)" marker anywhere in the list (a cursor.com sign-in lists non-Grok models too).
 */
export function parseGrokModels(out) {
  const lines = String(out ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const header = /^You are logged in with (grok\.com|cursor\.com)\.$/.exec(lines[0] ?? '');
  if (!header || !GROK_SIGN_IN_HEADERS.has(lines[0])) return null;
  let defaultLine = null;
  let marked = null;
  let listed = false;
  const models = [];
  for (const line of lines.slice(1)) {
    const named = /^Default model: ([\w./:-]+)$/.exec(line);
    if (named && !listed && defaultLine === null) { defaultLine = named[1]; continue; }
    if (line === 'Available models:' && !listed) { listed = true; continue; }
    const entry = listed ? GROK_ENTRY.exec(line) : null;
    if (!entry || (entry[1] === '-' && entry[3]) || (entry[1] === '*' && !entry[3]) || (entry[3] && marked !== null)) return null;
    models.push(entry[2]);
    if (entry[3]) marked = entry[2];
  }
  if (!models.length) return null;
  return { host: header[1], defaultModel: marked ?? defaultLine, models };
}

/**
 * Why this Grok model can't be used for hub jobs, or null. It must be a Grok model (never auto,
 * auto-smart or another vendor's model), and when the CLI's model list is known, be in it.
 */
export function grokModelProblem(model, available = null) {
  if (typeof model !== 'string' || !/^grok-/.test(model) || !GROK_MODEL_ID.test(model)) {
    return `Grok model "${model}" must be a grok-* model (set agents.grok.model in ~/.agent-hub/config.json; hub never runs Grok on auto or another vendor's model)`;
  }
  if (Array.isArray(available) && !available.includes(model)) {
    return `Grok model "${model}" is not in the \`grok models\` list (set agents.grok.model in ~/.agent-hub/config.json)`;
  }
  return null;
}

/** GH-352: why Grok jobs can't start with the models chosen for them (models.perAi, else agents.grok.model), or null. */
export function grokModelsProblem(config, available = null) {
  return grokModelsFor(config).map((m) => grokModelProblem(m, available)).find(Boolean) || null;
}

/** Short, fixed reasons shared by dispatch and Doctor. */
export function signInBlock({ kind }) {
  switch (kind) {
    case 'subscription':
      return null;
    case 'skipped':
      return 'subscription runners are disabled in CI or cloud';
    case 'api-key':
      return 'signed in with an API key (subscription sign-in required)';
    case 'signed-out':
      return 'not signed in';
    default:
      return "couldn't confirm subscription sign-in";
  }
}

/** One process-local cache per probe/environment, storing only classified status. */
export function createSignInCheck(run, { env = process.env, clock = Date.now } = {}) {
  const entries = new Map();
  return async (agent) => {
    // These environment restrictions apply immediately, even to a cached runner.
    if (apiKeyVarsSet(agent, env).length || detectCiOrCloud(env).length) {
      return checkCliSignIn(agent, run, { env });
    }
    const cached = entries.get(agent);
    if (cached && clock() < cached.expires) return cached.status;
    const entry = { expires: Infinity };
    entries.set(agent, entry);
    entry.status = checkCliSignIn(agent, run, { env }).then((status) => {
      // Retry negative results promptly, including transient Grok signed-out output.
      entry.expires = clock() + (status.kind === 'subscription' ? 120_000 : 15_000);
      return status;
    }, (error) => {
      entries.delete(agent);
      throw error;
    });
    return entry.status;
  };
}

/** Why dispatch must refuse to start this runner, or null if allowed. */
export async function runnerGuardBlock(agent, { env = process.env, config = null, run,
  check = () => checkCliSignIn(agent, run, { env }),
} = {}) {
  const configured = runnerConfigBlock(agent, { env, config });
  if (configured) return configured;
  const status = await check(agent);
  return signInBlock(status)
    || (agent === 'grok' && status.models ? grokModelsProblem(config, status.models) : null);
}

/** Returns CI or cloud environment indicators currently set, or [] on a local machine. */
export function detectCiOrCloud(env = process.env) {
  const hits = [];
  for (const name of [...CI_ENVS, ...CLOUD_ENVS]) {
    if (isTruthyEnv(getEnvInsensitive(env, name))) hits.push(name);
  }
  return hits;
}

const PAID_PLANS = {
  codex: /^chatgpt (?:plus|pro|team|enterprise)$/i,
  claude: /^(?:pro|max(?:[_ -]?\d+x)?|team|enterprise)$/i,
  antigravity: /^(?:google )?(?:one )?ai (?:pro|ultra)$/i,
  grok: /^(?:super\s?grok(?: heavy)?|x premium\+?)$/i,
  muse: /^muse code everyday usage$/i,
};

const API_KEY_MODE = /^(?:api[_ -]?key|api|console)$/i;
const API_KEY_STATUS = /^(?:(?:(?:logged in|signed in|authenticated) (?:using|via|with)|using) (?:an? )?(?:amazon bedrock )?(?:api[ _-]key|[a-z]+_api_key)(?:\s+-\s+\S+| from config)?|api key configured(?:\s+-\s+\S+)?|reason:\s*api_key(?: \(no subscription allowance\))?)$/im;
const SIGNED_OUT_STATUS = /^(?:(?:you are )?(?:not logged in|not authenticated|logged out|signed out)|error: please sign in to view available models)[.!]?$/im;

function parseStatusObject(out) {
  try {
    const value = JSON.parse(out);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function isPaidPlan(agent, value) {
  return typeof value === 'string' && PAID_PLANS[agent].test(value.trim());
}

function hasPaidField(agent, status, fields) {
  const values = fields.filter((field) => Object.hasOwn(status, field));
  return values.length > 0 && values.every((field) => isPaidPlan(agent, status[field]));
}

function isValidPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

const MODEL_AUTH_FIELDS = ['loggedIn', 'authenticated'];
const modelSignIn = (status) => MODEL_AUTH_FIELDS.some((field) => status[field] === true);

const ANTIGRAVITY_USAGE_PROBE = {
  command: ['agy', 'usage'],
  paidText: (out) => out.split(/\r?\n/).some((line) => {
    const row = /^Gemini Models\t(?:Weekly|Five Hour) Limit Remaining\t(\d{1,3}(?:\.\d+)?)%\t(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)$/.exec(line);
    if (!row || !isValidPercent(Number(row[1]))) return false;

    const reset = Date.parse(row[2]);
    return reset >= Date.UTC(1970, 0, 2)
      && new Date(reset).toISOString() === row[2].replace(/Z$/, '.000Z');
  }),
};

const MUSE_NO_USAGE_HINT = 'the server sent no usage data for this subscription; this can happen before your first use in a new window';

function hasMuseUsage(out) {
  const [tier, window, weekly, ...extra] = out.split(/\r?\n/);
  const plan = /^Tier: (.+)$/i.exec(tier)?.[1];
  const windowPercent = /^Window: (\d{1,3}(?:\.\d+)?)% used, resets in \d+[dhms](?: \d+[dhms])*$/i.exec(window)?.[1];
  const weeklyPercent = /^Weekly: (\d{1,3}(?:\.\d+)?)% used, resets in \d+[dhms](?: \d+[dhms])*$/i.exec(weekly)?.[1];
  return extra.length === 0 && isPaidPlan('muse', plan)
    && isValidPercent(Number(windowPercent)) && isValidPercent(Number(weeklyPercent));
}

// Each probe lists the status fields that can prove paid sign-in. Model names, plan
// labels in JSON, and generic OAuth messages cannot prove it.
const SIGN_IN_PROBES = {
  claude: {
    command: ['claude', 'auth', 'status', '--json'],
    apiKey: (status) => [status.apiKeySource, status.api_key_source].some(
      (source) => typeof source === 'string' && !/^(?:none)?$/i.test(source.trim()),
    ),
    signedIn: (status) => status.loggedIn === true,
    paidJson: (status) => status.loggedIn === true
      && hasPaidField('claude', status, ['subscriptionType', 'subscription_type']),
  },
  codex: {
    command: ['codex', 'login', 'status'],
    // The CLI reports the sign-in method without reporting the account tier.
    paidText: (out) => /^Logged in using ChatGPT$/i.test(out),
    planField: /^Plan:\s*(.+)$/i,
  },
  antigravity: {
    command: ['agy', 'models'],
    fallback: ANTIGRAVITY_USAGE_PROBE,
    paidJson: (status) => modelSignIn(status)
      && hasPaidField('antigravity', status, ['subscription', 'subscriptionType', 'subscription_type', 'plan', 'tier']),
    planInStatus: /^Signed in with Google account \((.+) subscription\)$/i,
    planField: /^Subscription:\s*(.+)$/i,
  },
  grok: {
    command: ['grok', 'models'],
    paidText: (out) => parseGrokModels(out) !== null,
    models: (out) => parseGrokModels(out)?.models,
    paidJson: (status) => modelSignIn(status)
      && hasPaidField('grok', status, ['subscription', 'subscriptionTier', 'subscription_tier', 'plan', 'tier']),
    planInStatus: /^(?:Signed|Logged) in (?:using|with|via) (.+)$/i,
    planField: /^Subscription:\s*(.+)$/i,
  },
  muse: {
    command: ['muse', 'usage'],
    apiKey: (status) => status.reason === 'api_key',
    paidText: (out) => {
      if (out === `No usage data (server_sent_no_usage): ${MUSE_NO_USAGE_HINT}`) return true;
      const match = /^(?:(?:subscription|weekly|daily|5-hour|everyday) )?allowance:\s*(?:(\d{1,3}(?:\.\d+)?)%\s+(?:left|used|remaining)|(?:left|used|remaining):?\s+(\d{1,3}(?:\.\d+)?)%)$/i.exec(out);
      return (match !== null && isValidPercent(Number(match[1] ?? match[2]))) || hasMuseUsage(out);
    },
    paidJson: (status) => {
      const { allowance, hint, reason, schemaVersion } = status;
      if (reason === 'server_sent_no_usage') {
        return Object.keys(status).length === 4 && allowance === null
          && hint === MUSE_NO_USAGE_HINT && schemaVersion === 1;
      }
      return reason == null && isPaidPlan('muse', allowance?.tier)
        && [allowance.window, allowance.weekly].some((window) => isValidPercent(window?.usedPercent));
    },
  },
};

/**
 * Checks CLI status for positive paid sign-in evidence. Skips the probe if the
 * supplied environment has the runner's API key or indicates CI/cloud.
 * Returns { kind: 'subscription' | 'api-key' | 'signed-out' | 'unknown' | 'skipped', ... }.
 */
export async function checkCliSignIn(agent, run, { env = null } = {}) {
  if (env) {
    if (apiKeyVarsSet(agent, env).length) return { kind: 'skipped', reason: 'api-key-env' };
    if (detectCiOrCloud(env).length) return { kind: 'skipped', reason: 'ci-or-cloud' };
  }
  if (!Object.hasOwn(SIGN_IN_PROBES, agent)) return { kind: 'unknown' };
  const probe = SIGN_IN_PROBES[agent];
  const status = await runSignInProbe(agent, probe, run);
  if (status.kind === 'unknown' && probe.fallback) {
    const fallback = await runSignInProbe(agent, probe.fallback, run);
    if (fallback.kind !== 'unknown') return fallback;
  }
  return status;
}

async function runSignInProbe(agent, probe, run) {
  const [program, ...args] = probe.command;
  const result = await run(program, args);
  const out = String(result?.out || '').trim();
  const status = parseStatusObject(out);
  if (status) {
    const methods = [status.authMethod, status.auth_method, status.authMode, status.auth_mode];
    if (probe.apiKey?.(status) || methods.some((method) => typeof method === 'string' && API_KEY_MODE.test(method.trim()))) {
      return { kind: 'api-key' };
    }
    if (status.loggedIn === false || status.authenticated === false) return { kind: 'signed-out' };
    if (result?.code === 0 && probe.paidJson?.(status)) return { kind: 'subscription' };
    if (probe.signedIn?.(status)) return { kind: 'unknown', signedIn: true };
  } else {
    if (API_KEY_STATUS.test(out)) return { kind: 'api-key' };
    if (SIGNED_OUT_STATUS.test(out)) return { kind: 'signed-out' };
    if (result?.code === 0) {
      const [header, ...models] = out.split(/\r?\n/);
      const plan = probe.planInStatus?.exec(header)?.[1] ?? probe.planField?.exec(header)?.[1];
      if (isPaidPlan(agent, plan) && models.every((model) => /^[\w./:-]+$/.test(model.trim()))) {
        return { kind: 'subscription' };
      }
      if (probe.paidText?.(out)) return { kind: 'subscription', ...(probe.models ? { models: probe.models(out) } : {}) };
    }
  }
  return { kind: 'unknown' };
}

/** Config dir env overrides per runner (for synced/shared-path detection). */
const CONFIG_DIR_ENVS = {
  claude: ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  antigravity: ['ANTIGRAVITY_HOME', 'GEMINI_CLI_HOME'],
  grok: ['GROK_HOME'],
  muse: [],
};

/** Known auth / credential file locations for each runner. */
export function authFilesFor(agent, { home = os.homedir(), env = process.env } = {}) {
  const xdgConfig = getEnvInsensitive(env, 'XDG_CONFIG_HOME') || path.join(home, '.config');
  switch (agent) {
    case 'claude': {
      const dir = getEnvInsensitive(env, 'CLAUDE_CONFIG_DIR') || path.join(home, '.claude');
      return [
        { file: path.join(dir, '.credentials.json'), dedicated: true },
        { file: path.join(dir, 'credentials.json'), dedicated: true },
        { file: getEnvInsensitive(env, 'CLAUDE_CONFIG_DIR') ? path.join(dir, '.claude.json') : path.join(home, '.claude.json'), dedicated: false },
      ];
    }
    case 'codex': {
      const dir = getEnvInsensitive(env, 'CODEX_HOME') || path.join(home, '.codex');
      return [
        { file: path.join(dir, 'auth.json'), dedicated: true },
      ];
    }
    case 'antigravity': {
      const geminiDir = getEnvInsensitive(env, 'GEMINI_CLI_HOME') || path.join(home, '.gemini');
      const agyDir = getEnvInsensitive(env, 'ANTIGRAVITY_HOME') || path.join(geminiDir, 'antigravity-cli');
      return [
        { file: path.join(geminiDir, 'oauth_creds.json'), dedicated: true },
        { file: path.join(geminiDir, 'google_accounts.json'), dedicated: true },
        { file: path.join(agyDir, 'auth.json'), dedicated: true },
        { file: path.join(agyDir, 'credentials.json'), dedicated: true },
      ];
    }
    case 'grok': {
      const dir = getEnvInsensitive(env, 'GROK_HOME') || path.join(home, '.grok');
      return [
        { file: path.join(dir, 'auth.json'), dedicated: true },
        { file: path.join(dir, 'credentials.json'), dedicated: true },
        { file: path.join(dir, 'session.json'), dedicated: true },
      ];
    }
    case 'muse': {
      return [
        { file: path.join(home, '.muse', 'auth.json'), dedicated: true },
        { file: path.join(home, '.muse', 'credentials.json'), dedicated: true },
        { file: path.join(xdgConfig, 'muse', 'auth.json'), dedicated: true },
        { file: path.join(xdgConfig, 'muse', 'credentials.json'), dedicated: true },
      ];
    }
    default:
      return [];
  }
}

const normalizeHost = (h) => String(h || '').trim().toLowerCase().replace(/\.local$/i, '');

function currentHomeSignature(home) {
  const raw = String(home || '').trim();
  const win = raw.match(/^[a-z]:[\\/]users[\\/]([^\\/]+)/i);
  if (win) return { kind: 'win', user: win[1].toLowerCase() };
  const mac = raw.match(/^\/Users\/([^/]+)/);
  if (mac) return { kind: 'mac', user: mac[1].toLowerCase() };
  const linux = raw.match(/^\/home\/([^/]+)/);
  if (linux) return { kind: 'linux', user: linux[1].toLowerCase() };
  return { kind: null, user: path.basename(raw.replace(/[\\/]+$/, '')).toLowerCase() };
}

function hasForeignHomePath(str, homeSig) {
  if (typeof str !== 'string' || str.length < 6 || str.length > 500) return false;
  const patterns = [
    ['win', /(?:^|[\s"'=])([a-z]:[\\/]users[\\/]([^\\/\s"']+))(?:[\\/]|$)/i],
    ['mac', /(?:^|[\s"'=])(\/Users\/([^/\s"']+))(?:\/|$)/],
    ['linux', /(?:^|[\s"'=])(\/home\/([^/\s"']+))(?:\/|$)/],
  ];
  for (const [kind, re] of patterns) {
    const m = str.match(re);
    if (!m) continue;
    const foundUser = m[2].toLowerCase();
    if (homeSig.kind && homeSig.kind !== kind) return true;
    if (foundUser && foundUser !== homeSig.user) return true;
  }
  return false;
}

function inspectAuthJson(obj, currentHost, homeSig, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return [];
  const reasons = new Set();
  const entries = Array.isArray(obj) ? obj.map((v, i) => [String(i), v]) : Object.entries(obj);
  for (const [key, val] of entries) {
    if (!Array.isArray(obj) && hasForeignHomePath(key, homeSig)) {
      reasons.add('references another user home path');
    }
    if (typeof val === 'string') {
      const k = key.toLowerCase();
      if (HOSTNAME_KEYS.has(k)) {
        const trimmed = val.trim();
        if (trimmed && !/:\/\//.test(trimmed) && normalizeHost(trimmed) !== currentHost) {
          reasons.add('references another computer');
        }
      }
      if (hasForeignHomePath(val, homeSig)) {
        reasons.add('references another user home path');
      }
    } else if (val && typeof val === 'object') {
      for (const r of inspectAuthJson(val, currentHost, homeSig, depth + 1)) reasons.add(r);
    }
  }
  return [...reasons];
}

function displayPath(file, home) {
  if (home && file.startsWith(home + path.sep)) return `~${file.slice(home.length)}`;
  return file;
}

/**
 * Checks whether any auth files for `agent` look copied or shared from another computer.
 * Never returns or logs credential contents — only file paths and structural reasons.
 */
export function checkCopiedAuth(agent, {
  home = os.homedir(),
  env = process.env,
  hostname = os.hostname(),
  platform = process.platform,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
} = {}) {
  const warnings = [];
  const seen = new Set();

  for (const envName of CONFIG_DIR_ENVS[agent] || []) {
    const dir = getEnvInsensitive(env, envName);
    if (dir && SYNCED_DIR_RE.test(dir)) {
      warnings.push({ file: envName, reason: 'points inside a cloud-synced or shared folder' });
    }
  }

  const currentHost = normalizeHost(hostname);
  const homeSig = currentHomeSignature(home);

  for (const { file, dedicated } of authFilesFor(agent, { home, env })) {
    if (seen.has(file)) continue;
    seen.add(file);

    let lstat;
    try {
      lstat = fs.lstatSync(file);
    } catch {
      continue; // file does not exist
    }

    const label = displayPath(file, home);
    const reasons = [];

    if (lstat.isSymbolicLink()) {
      let target = '';
      try { target = fs.readlinkSync(file); } catch { /* ignore */ }
      if (target && SYNCED_DIR_RE.test(target)) {
        reasons.push('symlinked to a cloud-synced or shared folder');
      } else {
        reasons.push('symlinked auth file');
      }
    }

    let stat = lstat;
    if (lstat.isSymbolicLink()) {
      try { stat = fs.statSync(file); } catch { stat = null; }
    }

    let real = file;
    try { real = fs.realpathSync(file); } catch { /* ignore */ }
    if (SYNCED_DIR_RE.test(file) || SYNCED_DIR_RE.test(real)) {
      if (!reasons.some((r) => r.includes('synced'))) reasons.push('inside a cloud-synced or shared folder');
    }

    if (stat && stat.isFile()) {
      if (platform !== 'win32') {
        if (typeof uid === 'number' && typeof stat.uid === 'number' && stat.uid !== uid) {
          reasons.push('owned by another user');
        }
        if (dedicated && (stat.mode & 0o004) !== 0) {
          reasons.push('world-readable permissions (may have been copied without preserving mode 0600)');
        }
      }

      if (file.endsWith('.json') && stat.size <= MAX_AUTH_JSON_BYTES) {
        try {
          const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
          for (const r of inspectAuthJson(parsed, currentHost, homeSig)) {
            reasons.push(r);
          }
        } catch {
          // ignore unreadable or non-JSON auth files
        }
      }
    }

    if (reasons.length) {
      warnings.push({ file: label, reason: reasons.join('; ') });
    }
  }

  return warnings;
}
