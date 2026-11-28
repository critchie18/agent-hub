import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

export function writeConfig(config) {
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
