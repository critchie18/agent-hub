#!/usr/bin/env node
import { run } from '../src/cli.js';
import { getDb } from '../src/db.js';
import { Hub } from '../src/store.js';
import { HubError } from '../src/errors.js';
import { readConfig } from '../src/config.js';

// Google's libraries print technical warnings (e.g. while probing for a cloud
// server) that would only confuse people and agents; hide just those.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w?.name === 'MetadataLookupWarning') return;
  console.error(`${w.name}: ${w.message}`);
});

let hub;
let failed = false;
const getHub = () => (hub ??= new Hub(getDb(), { staleHours: Number(process.env.HUB_STALE_HOURS) || undefined }));

function explain(e) {
  if (e instanceof HubError) return e.message;
  const msg = e?.message || String(e);
  if (/invalid_grant|invalid_rapt|invalid_client|reauth|token has been expired or revoked|Getting metadata from plugin failed/i.test(msg)) {
    return 'Google did not accept this computer\'s sign-in (it may have expired). Sign in again, then retry:\n  gcloud auth application-default login';
  }
  if (/Could not load the default credentials/i.test(msg)) {
    return 'This computer is not signed in to Google for programs. Run:\n  gcloud auth application-default login';
  }
  if (/quota project/i.test(msg)) {
    const id = readConfig()?.projectId || '<your-firebase-project-id>';
    return `Google needs a project to bill (it stays free). Run:\n  gcloud auth application-default set-quota-project ${id}`;
  }
  if (/SERVICE_DISABLED|has not been used in project|is disabled/i.test(msg)) {
    return 'The Firestore service is turned off for this Google project. In the Firebase console, open Firestore Database and click Create database.';
  }
  if (e?.code === 7 || /PERMISSION_DENIED/.test(msg)) {
    return (
      'The database refused access. Check that Firestore is turned on in your Firebase project, ' +
      'that the project ID given to hub init is right, and that the Google account you signed in with ' +
      '(gcloud auth application-default login) is an owner or editor of that project.'
    );
  }
  if (e?.code === 5 || /NOT_FOUND/.test(msg)) {
    return 'The database was not found. In the Firebase console, open Firestore Database and click Create database.';
  }
  if (e?.code === 14 || /UNAVAILABLE|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/.test(msg)) {
    return (
      'Could not reach the database. Check your internet connection and try again.\n' +
      '(Running inside Codex? Its sandbox blocks the internet unless network_access is turned on; see the README.)'
    );
  }
  return `Unexpected error: ${msg}${process.env.HUB_DEBUG ? `\n${e?.stack}` : ''}`;
}

// When one of several parallel requests fails, the others fail too once the
// connection closes; the first error has already been explained, so stay quiet.
process.on('unhandledRejection', (e) => {
  if (failed || /has already been terminated/.test(e?.message || '')) return;
  console.error(explain(e));
  process.exitCode = 1;
});

let code = 0;
try {
  await run(process.argv.slice(2), { getHub });
} catch (e) {
  console.error(explain(e));
  failed = true;
  code = 1;
}

// Close the database connection so Node can exit on its own once all output
// has been written. (Calling process.exit() straight away can cut output short
// when an agent reads it through a pipe, especially on Windows.)
process.exitCode = code;
try {
  if (hub) await hub.db.terminate();
} catch {
  // already closed or never opened
}
// Safety net in case something keeps the process alive; unref() means it
// never delays a normal exit.
setTimeout(() => process.exit(code), 3000).unref();
