import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
 * Why dispatch must refuse to start this runner right now, or null if allowed.
 * Shared by delegate.canRun, dispatch, and hub doctor.
 */
export function runnerGuardBlock(agent, { env = process.env, config = null } = {}) {
  if (!isUnattendedAllowed(agent, config)) {
    return `hub may not start ${agent} unattended (turn on: hub agents unattended ${agent} on)`;
  }
  const keys = apiKeyVarsSet(agent, env);
  if (keys.length) {
    return `${keys.join(', ')} is set (subscription sign-in only; unset ${keys.join(' ')} to dispatch ${agent} jobs)`;
  }
  return null;
}

/** Returns CI or cloud environment indicators currently set, or [] on a local machine. */
export function detectCiOrCloud(env = process.env) {
  const hits = [];
  for (const name of [...CI_ENVS, ...CLOUD_ENVS]) {
    if (isTruthyEnv(getEnvInsensitive(env, name))) hits.push(name);
  }
  return hits;
}

function parseFirstJsonObject(text) {
  const idx = text.indexOf('{');
  if (idx < 0) return null;
  try {
    const parsed = JSON.parse(text.slice(idx));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const HELP_OR_CAPABILITY_RE = /\b(?:run\s+\w+\s+(?:login|auth)|to\s+(?:use|enable|activate|sign\s+in|log\s+in)|is\s+(?:supported|available|required|optional)|(?:login|sign[\s-]?in)\s+(?:is\s+)?(?:required|needed|supported|available)|upgrade\s+to)\b/i;

const NEGATED_SUB_RE = /\b(?:no|without|not\s+(?:a|an|using|on|active))\s+(?:an?\s+)?(?:active\s+)?(?:(?:chatgpt|google|super\s*grok|grok|muse)\s+)?(?:subscription|plan|allowance|oauth)\b|\b(?:subscription|plan|tier|allowance)\s*(?::|=|\bis\b)\s*(?:none|null|unknown|n\/a|na|free|inactive|expired|canceled|cancelled|unpaid)\b/i;

const NON_SUBSCRIPTION_VALUES = new Set([
  '', 'none', 'null', 'nil', 'undefined', 'unknown', 'unverified', 'unspecified',
  'n/a', 'na', 'false', '0', 'no', 'off', 'inactive', 'expired', 'canceled', 'cancelled',
  'disabled', 'free', 'unpaid', 'api', 'api_key', 'api-key', 'apikey', 'console',
  'payg', 'pay-as-you-go', 'other', 'default', 'pending', 'required',
  'supported', 'available', 'optional', 'enabled',
]);

const CLAUDE_SUB_RE = /^(?:claude[_ -]?)?(?:pro|max(?:[_ -]?\d+x)?|team|enterprise)(?:[_ -]?(?:plan|tier|subscription))?$/;
const CODEX_PLAN_RE = /^(?:chatgpt\s+(?:plus|pro|team|enterprise)|plus|pro|team|enterprise|active)(?:\s+(?:plan|tier|subscription))?$/i;
const AGY_PLAN_RE = /^(?:(?:google\s+)?(?:one\s+)?ai\s+(?:pro|ultra)|google\s+one(?:\s+ai\s+(?:pro|ultra|premium))?|pro|ultra|team|enterprise|active)(?:\s+(?:plan|tier|subscription))?$/i;
const GROK_PLAN_RE = /^(?:super\s*grok(?:\s+heavy)?|grok\s+(?:pro|heavy|plus)|x\s+premium\+?|pro|heavy|team|enterprise|active)(?:\s+(?:plan|tier|subscription))?$/i;
const MUSE_PLAN_RE = /^(?:muse(?:\s+code)?\s+(?:everyday(?:\s+usage)?|pro|plus|team|enterprise)|everyday(?:\s+usage)?|pro|plus|team|enterprise|active)(?:\s+(?:plan|tier|subscription))?$/i;

function isValidPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function hasExplicitPlanField(lines, planValueRe) {
  for (const line of lines) {
    if (HELP_OR_CAPABILITY_RE.test(line) || NEGATED_SUB_RE.test(line)) continue;
    const m = line.match(/^\s*(?:subscription(?:\s+(?:plan|tier|type|status))?|plan|tier)\s*:\s*(.+?)\s*$/i);
    if (!m) continue;
    const val = m[1].trim();
    if (!val || NON_SUBSCRIPTION_VALUES.has(val.toLowerCase())) continue;
    if (planValueRe.test(val)) return true;
  }
  return false;
}

function hasActiveSignInLine(lines, lineRe) {
  for (const line of lines) {
    if (HELP_OR_CAPABILITY_RE.test(line) || NEGATED_SUB_RE.test(line)) continue;
    if (lineRe.test(line)) return true;
  }
  return false;
}

function hasRealJsonPlan(parsed, keys, planValueRe) {
  for (const key of keys) {
    if (!Object.hasOwn(parsed, key)) continue;
    const raw = parsed[key];
    if (typeof raw !== 'string') continue;
    const val = raw.trim();
    if (val && !NON_SUBSCRIPTION_VALUES.has(val.toLowerCase()) && planValueRe.test(val)) return true;
  }
  return false;
}

function hasValidMuseAllowance(allowance) {
  if (!allowance || typeof allowance !== 'object' || Array.isArray(allowance)) return false;
  if (Object.hasOwn(allowance, 'tier') && allowance.tier !== null && allowance.tier !== undefined) {
    const tier = String(allowance.tier).trim().toLowerCase();
    if (NON_SUBSCRIPTION_VALUES.has(tier)) return false;
  }
  return isValidPercent(allowance.window?.usedPercent)
    || isValidPercent(allowance.window?.remainingPercent)
    || isValidPercent(allowance.weekly?.usedPercent)
    || isValidPercent(allowance.weekly?.remainingPercent)
    || isValidPercent(allowance.usedPercent)
    || isValidPercent(allowance.remainingPercent);
}

function hasMuseUsageText(lines) {
  for (const line of lines) {
    if (HELP_OR_CAPABILITY_RE.test(line) || NEGATED_SUB_RE.test(line)) continue;
    const m = line.match(/^\s*(?:(?:subscription|weekly|daily|5-hour|everyday)\s+)?allowance\b[^:\n]*:\s*(?:(\d{1,3}(?:\.\d+)?)%\s*(?:left|used|remaining)\b|(?:left|used|remaining)\s*:?\s*(\d{1,3}(?:\.\d+)?)%)/i);
    if (!m) continue;
    const pct = Number(m[1] ?? m[2]);
    if (Number.isFinite(pct) && pct >= 0 && pct <= 100) return true;
  }
  return false;
}

/**
 * Checks whether a runner is signed in as a subscription login (not an API key) using the
 * CLI's own status command. Requires unambiguous positive subscription evidence or a valid
 * subscription usage payload to report 'subscription'; anything ambiguous, empty, 'unknown',
 * or help/login text reports 'unknown'. When `env` is supplied, skips probing if the runner's
 * matching API-key env var is set or CI/cloud is detected.
 * Returns { kind: 'subscription' | 'api-key' | 'signed-out' | 'unknown' | 'skipped', ... }.
 */
export async function checkCliSignIn(agent, run, { env = null } = {}) {
  if (env) {
    if (apiKeyVarsSet(agent, env).length) return { kind: 'skipped', reason: 'api-key-env' };
    if (detectCiOrCloud(env).length) return { kind: 'skipped', reason: 'ci-or-cloud' };
  }
  switch (agent) {
    case 'claude': {
      const r = await run('claude', ['auth', 'status', '--json']);
      const out = String(r?.out || '');
      const parsed = parseFirstJsonObject(out);
      if (parsed) {
        if (parsed.loggedIn === false) return { kind: 'signed-out' };
        const method = String(parsed.authMethod || parsed.auth_method || '').trim().toLowerCase();
        const keySource = String(parsed.apiKeySource || parsed.api_key_source || '').trim().toLowerCase();
        const rawSub = parsed.subscriptionType ?? parsed.subscription_type;
        const subType = typeof rawSub === 'string' ? rawSub.trim().toLowerCase() : '';
        if (/api[_ -]?key|^api$|^console$/.test(method) || (keySource && keySource !== 'none')) {
          return { kind: 'api-key' };
        }
        const positiveMethod = /^(claude\.ai|oauth|oauth[_-]?token|subscription)$/.test(method);
        const positiveSub = CLAUDE_SUB_RE.test(subType);
        const invalidSub = typeof rawSub === 'string' && !positiveSub;
        if (r?.code === 0 && parsed.loggedIn === true && !invalidSub && (positiveMethod || positiveSub)) {
          return { kind: 'subscription' };
        }
        if (parsed.loggedIn === true) return { kind: 'unknown', signedIn: true };
        return { kind: 'unknown' };
      }
      if (/\bapi[\s_-]*key\b|ANTHROPIC_API_KEY/i.test(out)) return { kind: 'api-key' };
      if (/not logged in|not authenticated|logged out|signed out/i.test(out)) return { kind: 'signed-out' };
      return { kind: 'unknown' };
    }
    case 'codex': {
      const r = await run('codex', ['login', 'status']);
      const out = String(r?.out || '');
      if (/\bapi[\s_-]*key\b|OPENAI_API_KEY/i.test(out)) return { kind: 'api-key' };
      if (/not logged in|not authenticated|logged out|signed out/i.test(out)) return { kind: 'signed-out' };
      if (r?.code === 0 && !NEGATED_SUB_RE.test(out)) {
        const lines = out.split(/\r?\n/);
        if (hasActiveSignInLine(lines, /^\s*(?:logged|signed)\s+in\s+(?:using|with|via)\s+(?:a\s+)?(?:chatgpt(?:\s+(?:account|subscription|plus|pro|team|enterprise))?|oauth(?:\s+token)?|(?:an?\s+)?active\s+subscription)\b/i)
          || hasExplicitPlanField(lines, CODEX_PLAN_RE)) {
          return { kind: 'subscription' };
        }
      }
      return { kind: 'unknown' };
    }
    case 'antigravity': {
      const r = await run('agy', ['models']);
      const out = String(r?.out || '');
      if (/\bapi[\s_-]*key\b|GEMINI_API_KEY/i.test(out)) return { kind: 'api-key' };
      if (/\bsign in\b|not logged in|not authenticated|logged out|signed out/i.test(out)) return { kind: 'signed-out' };
      const parsed = out.trimStart().startsWith('{') ? parseFirstJsonObject(out) : null;
      if (parsed) {
        if (parsed.loggedIn === false || parsed.authenticated === false) return { kind: 'signed-out' };
        if (r?.code === 0 && hasRealJsonPlan(parsed, ['subscription', 'subscriptionType', 'subscription_type', 'plan', 'tier'], AGY_PLAN_RE)) {
          return { kind: 'subscription' };
        }
        return { kind: 'unknown' };
      }
      if (r?.code === 0 && !NEGATED_SUB_RE.test(out)) {
        const lines = out.split(/\r?\n/);
        if (hasExplicitPlanField(lines, AGY_PLAN_RE)
          || hasActiveSignInLine(lines, /^\s*(?:signed|logged)\s+in\s+(?:with|via|using|as)\b.*\b(?:(?:google\s+)?(?:one\s+)?ai\s+(?:pro|ultra)|google\s+one|active)\s+(?:subscription|plan|tier)\b/i)) {
          return { kind: 'subscription' };
        }
      }
      return { kind: 'unknown' };
    }
    case 'grok': {
      const r = await run('grok', ['models']);
      const out = String(r?.out || '');
      if (/not authenticated|not logged in|logged out|signed out/i.test(out)) return { kind: 'signed-out' };
      if (/\bapi[\s_-]*key\b|XAI_API_KEY/i.test(out)) return { kind: 'api-key' };
      const parsed = out.trimStart().startsWith('{') ? parseFirstJsonObject(out) : null;
      if (parsed) {
        if (parsed.loggedIn === false || parsed.authenticated === false) return { kind: 'signed-out' };
        if (r?.code === 0 && hasRealJsonPlan(parsed, ['subscription', 'subscriptionTier', 'subscription_tier', 'plan', 'tier'], GROK_PLAN_RE)) {
          return { kind: 'subscription' };
        }
        return { kind: 'unknown' };
      }
      if (r?.code === 0 && !NEGATED_SUB_RE.test(out)) {
        const lines = out.split(/\r?\n/);
        if (hasExplicitPlanField(lines, GROK_PLAN_RE)
          || hasActiveSignInLine(lines, /^\s*(?:signed|logged)\s+in\s+(?:with|via|using|as)\b.*\b(?:super\s*grok(?:\s+heavy)?|grok\s+(?:pro|heavy)|x\s+premium\+?|active\s+subscription)\b/i)) {
          return { kind: 'subscription' };
        }
      }
      return { kind: 'unknown' };
    }
    case 'muse': {
      const r = await run('muse', ['usage']);
      const out = String(r?.out || '');
      const parsed = parseFirstJsonObject(out);
      if (parsed) {
        const reason = String(parsed.reason || '').trim().toLowerCase();
        if (reason === 'api_key') return { kind: 'api-key' };
        if (parsed.loggedIn === false || parsed.authenticated === false) return { kind: 'signed-out' };
        if (r?.code === 0 && hasValidMuseAllowance(parsed.allowance)) return { kind: 'subscription' };
        return { kind: 'unknown' };
      }
      if (/not logged in|not authenticated|logged out|signed out/i.test(out)) return { kind: 'signed-out' };
      if (/\bapi[\s_-]*key\b|META_API_KEY/i.test(out)) return { kind: 'api-key' };
      if (r?.code === 0 && !NEGATED_SUB_RE.test(out)) {
        const lines = out.split(/\r?\n/);
        if (hasMuseUsageText(lines) || hasExplicitPlanField(lines, MUSE_PLAN_RE)) {
          return { kind: 'subscription' };
        }
      }
      return { kind: 'unknown' };
    }
    default:
      return { kind: 'unknown' };
  }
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
