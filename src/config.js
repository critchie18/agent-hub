import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HubError } from './errors.js';

/** Folder on this computer where the hub keeps its settings (and a key, if one is used). */
export function hubDir() {
  return process.env.HUB_HOME || path.join(os.homedir(), '.agent-hub');
}

/** Where `hub init --key` stores a service-account key. */
export function defaultKeyPath() {
  return path.join(hubDir(), 'service-account.json');
}

export function configPath() {
  return path.join(hubDir(), 'config.json');
}

/** { auth: 'google-login', projectId } | { auth: 'key' } | null */
export function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return null;
  }
}

/** AH-0241: a command the job broker runs for an AI job only reads the operator's config, never changes it. */
export function refuseBrokeredConfigWrite() {
  if (process.env.HUB_BROKERED === '1') {
    throw new HubError("An AI job can't change this computer's hub settings (~/.agent-hub/config.json). Ask the person to run the command.");
  }
}

export function writeConfig(config) {
  refuseBrokeredConfigWrite();
  fs.mkdirSync(hubDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + '\n');
}

/**
 * Where Google's gcloud tool saves your sign-in for programs to use
 * ("application default credentials").
 */
export function googleLoginPath() {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const base = process.env.CLOUDSDK_CONFIG
    ? process.env.CLOUDSDK_CONFIG
    : process.platform === 'win32'
      ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'gcloud')
      : path.join(os.homedir(), '.config', 'gcloud');
  return path.join(base, 'application_default_credentials.json');
}

/** Grok model hub passes to every Grok job when `agents.grok.model` isn't set in config.json. */
export const DEFAULT_GROK_MODEL = 'grok-4.7';

/**
 * The Grok model for hub jobs: `agents.grok.model` from config.json, else DEFAULT_GROK_MODEL.
 * Hub always passes it to `grok --model`, never relying on the CLI's own default ("auto-smart" on a
 * cursor.com sign-in can route to another vendor's model).
 */
export function grokModelFor(config) {
  const value = config?.agents?.grok?.model;
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_GROK_MODEL;
  return String(value).trim();
}

/**
 * GH-352: every Grok model a hub job may use: models.perAi.grok's own choice (else grokModelFor)
 * and each step's. Read as stored (the shared setting is checked when it is set), so the sign-in
 * guard can use it without the settings code.
 */
export function grokModelsFor(config) {
  const raw = config?.models?.perAi;
  const mine = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw.grok : undefined;
  const pick = (c) => {
    const v = typeof c === 'string' ? c : c && typeof c === 'object' ? c.model : undefined;
    return typeof v === 'string' && v.trim() && v.trim() !== 'default' ? v.trim() : null;
  };
  const steps = mine && typeof mine === 'object' && mine.steps && typeof mine.steps === 'object' && !Array.isArray(mine.steps)
    ? Object.values(mine.steps).map(pick).filter(Boolean) : [];
  return [...new Set([pick(mine) || grokModelFor(config), ...steps])];
}

// Retry counts exclude the first attempt. The failed-verdict limit retains one extra attempt
// for author rework, preserving the previous defaults of two failed jobs and three fail verdicts.
function countSetting(value, fallback, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

export function reviewLimits(config) {
  const retries = countSetting(config?.maxRetries, 1, 0, Number.MAX_SAFE_INTEGER - 2);
  const rawReviewRetries = config?.review && typeof config.review === 'object' && !Array.isArray(config.review)
    ? config.review.retries : undefined;
  const reviewRetries = countSetting(rawReviewRetries, retries, 0, 5);
  const breaker = countSetting(config?.reviewFailureBreaker, 3, 1, 1000);
  return { failedRuns: retries + 1, reviewRetries, reviewFailedRuns: reviewRetries + 1, failVerdicts: retries + 2, breaker };
}
