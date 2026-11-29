import fs from 'node:fs';
import { initializeApp, cert, applicationDefault, getApps } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { defaultKeyPath, readConfig, googleLoginPath } from './config.js';
import { HubError } from './errors.js';

export const LOGIN_STEPS = (projectId = '<your-firebase-project-id>') =>
  [
    '  gcloud auth application-default login',
    `  gcloud auth application-default set-quota-project ${projectId}`,
  ].join('\n');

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

/**
 * Checks that this computer is signed in to Google for programs
 * (gcloud auth application-default login) and that a quota project is set.
 */
export function checkGoogleLogin(projectId) {
  const file = googleLoginPath();
  if (!fs.existsSync(file)) {
    throw new HubError(
      'This computer is not signed in to Google for programs yet. Run these two commands ' +
        '(the first opens your browser to sign in):\n' +
        LOGIN_STEPS(projectId) +
        '\nDon\'t have the gcloud command? Install the Google Cloud CLI: https://cloud.google.com/sdk/docs/install'
    );
  }
  let creds;
  try {
    creds = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new HubError(`The Google sign-in file at ${file} is damaged. Sign in again:\n${LOGIN_STEPS(projectId)}`);
  }
  if (creds.type === 'authorized_user' && !creds.quota_project_id) {
    throw new HubError(
      'You are signed in, but Google also needs to know which project to bill (it stays free). Run:\n' +
        `  gcloud auth application-default set-quota-project ${projectId}`
    );
  }
  return { file, type: creds.type, quotaProject: creds.quota_project_id || null };
}

/**
 * Decides how to connect, without connecting:
 *  - emulator (tests), or
 *  - key: a service-account key file (HUB_CREDENTIALS, or one saved by hub init --key), or
 *  - google-login: your own Google sign-in from gcloud (saved by hub init <project-id>).
 */
export function connectionPlan() {
  if (process.env.FIRESTORE_EMULATOR_HOST) {
    return { mode: 'emulator', projectId: process.env.HUB_PROJECT_ID || 'demo-agent-hub' };
  }
  if (process.env.HUB_CLOUD === '1') {
    // The online hub on Cloud Run: the service's own identity, no key files.
    return { mode: 'cloud', projectId: process.env.HUB_PROJECT_ID || process.env.GOOGLE_CLOUD_PROJECT || undefined };
  }
  if (process.env.HUB_CREDENTIALS) {
    const key = readKey(process.env.HUB_CREDENTIALS);
    return { mode: 'key', projectId: key.project_id, key, keyFile: process.env.HUB_CREDENTIALS };
  }
  const config = readConfig();
  if (config?.auth === 'google-login' && config.projectId) {
    return { mode: 'google-login', projectId: config.projectId };
  }
  if (config?.auth === 'key' || fs.existsSync(defaultKeyPath())) {
    const key = readKey(defaultKeyPath());
    return { mode: 'key', projectId: key.project_id, key, keyFile: defaultKeyPath() };
  }
  throw new HubError(
    'This computer isn\'t connected to the hub database yet. Run:\n' +
      '  hub init <your-firebase-project-id>\n' +
      '(The ID is shown in the Firebase console under Project settings, e.g. agent-hub-rsc.)'
  );
}

let cached;

/** Connects to Firestore according to connectionPlan(). */
export function getDb() {
  if (cached) return cached;
  let app = getApps()[0];
  if (!app) {
    const plan = connectionPlan();
    if (plan.mode === 'emulator') app = initializeApp({ projectId: plan.projectId });
    else if (plan.mode === 'key') app = initializeApp({ credential: cert(plan.key), projectId: plan.projectId });
    else if (plan.mode === 'cloud') app = initializeApp({ credential: applicationDefault(), ...(plan.projectId ? { projectId: plan.projectId } : {}) });
    else {
      const login = checkGoogleLogin(plan.projectId);
      // Point Google's library at exactly the sign-in file we checked (it doesn't
      // look everywhere gcloud can save it, e.g. a custom CLOUDSDK_CONFIG folder).
      process.env.GOOGLE_APPLICATION_CREDENTIALS = login.file;
      app = initializeApp({ credential: applicationDefault(), projectId: plan.projectId });
    }
  }
  cached = getFirestore(app);
  return cached;
}
