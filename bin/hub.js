#!/usr/bin/env node
import { run } from '../src/cli.js';
import { getDb } from '../src/db.js';
import { Hub } from '../src/store.js';
import { HubError } from '../src/errors.js';

let hub;
const getHub = () => (hub ??= new Hub(getDb(), { staleHours: Number(process.env.HUB_STALE_HOURS) || undefined }));

function explain(e) {
  if (e instanceof HubError) return e.message;
  const msg = e?.message || String(e);
  if (e?.code === 7 || /PERMISSION_DENIED/.test(msg)) {
    return (
      'The database refused access. Check that Firestore is turned on in your Firebase project ' +
      'and that the key is from that project (run hub init --key <file> again).'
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

let code = 0;
try {
  await run(process.argv.slice(2), { getHub });
} catch (e) {
  console.error(explain(e));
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
