import { HubError } from './errors.js';
import { readConfig } from './config.js';

/** Turns any error into a plain-language message saying what to do. */
export function explain(e) {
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
      '(Running inside Codex? Its sandbox blocks the internet unless network access is on: run  hub setup-agents)'
    );
  }
  return `Unexpected error: ${msg}${process.env.HUB_DEBUG ? `\n${e?.stack}` : ''}`;
}
