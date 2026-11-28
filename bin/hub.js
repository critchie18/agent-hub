#!/usr/bin/env node
import { run } from '../src/cli.js';
import { getDb } from '../src/db.js';
import { Hub } from '../src/store.js';
import { HubError } from '../src/errors.js';

let hub;
const getHub = () => (hub ??= new Hub(getDb(), { staleHours: Number(process.env.HUB_STALE_HOURS) || undefined }));

try {
  await run(process.argv.slice(2), { getHub });
  process.exit(0);
} catch (e) {
  if (e instanceof HubError) {
    console.error(e.message);
  } else if (e?.code === 7 || /PERMISSION_DENIED/.test(e?.message || '')) {
    console.error(
      'The database refused access. Check that Firestore is turned on in your Firebase project ' +
        'and that the key is from that project (run hub init --key <file> again).'
    );
  } else if (e?.code === 5 || /NOT_FOUND/.test(e?.message || '')) {
    console.error(
      'The database was not found. In the Firebase console, open Build > Firestore Database and click Create database.'
    );
  } else if (e?.code === 14 || /UNAVAILABLE|ENOTFOUND|ECONNREFUSED/.test(e?.message || '')) {
    console.error('Could not reach the database. Check your internet connection and try again.');
  } else {
    console.error(`Unexpected error: ${e?.message || e}`);
    if (process.env.HUB_DEBUG) console.error(e?.stack);
  }
  process.exit(1);
}
