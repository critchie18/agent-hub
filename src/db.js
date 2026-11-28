import fs from 'node:fs';
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { credentialsPath } from './config.js';
import { HubError } from './errors.js';

/** Reads and checks a service-account key file. Throws HubError with a plain explanation. */
export function readKey(file) {
  if (!fs.existsSync(file)) {
    throw new HubError(
      `No database key found at ${file}.\n` +
        'Run: hub init --key /path/to/the-key-you-downloaded.json'
    );
  }
  let key;
  try {
    key = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new HubError(`The file at ${file} isn't a valid key (it isn't JSON). Download a new key and run hub init again.`);
  }
  if (key.type !== 'service_account' || !key.project_id || !key.private_key || !key.client_email) {
    throw new HubError(
      `The file at ${file} isn't a Firebase service-account key.\n` +
        'In the Firebase console: Project settings > Service accounts > Generate new private key.'
    );
  }
  return key;
}

let cached;

/** Connects to Firestore (or the local emulator when FIRESTORE_EMULATOR_HOST is set). */
export function getDb() {
  if (cached) return cached;
  let app = getApps()[0];
  if (!app) {
    if (process.env.FIRESTORE_EMULATOR_HOST) {
      app = initializeApp({ projectId: process.env.HUB_PROJECT_ID || 'demo-agent-hub' });
    } else {
      const key = readKey(credentialsPath());
      app = initializeApp({ credential: cert(key), projectId: key.project_id });
    }
  }
  cached = getFirestore(app);
  return cached;
}
