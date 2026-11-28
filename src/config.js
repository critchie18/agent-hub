import os from 'node:os';
import path from 'node:path';

/** Folder on this computer where the hub keeps its database key. */
export function hubDir() {
  return process.env.HUB_HOME || path.join(os.homedir(), '.agent-hub');
}

/** Where `hub init` stores the key. */
export function defaultKeyPath() {
  return path.join(hubDir(), 'service-account.json');
}

/** The key file actually used: an override from the environment, or the default. */
export function credentialsPath() {
  return process.env.HUB_CREDENTIALS || process.env.GOOGLE_APPLICATION_CREDENTIALS || defaultKeyPath();
}
