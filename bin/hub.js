#!/usr/bin/env node
import { run } from '../src/cli.js';
import { getDb } from '../src/db.js';
import { Hub } from '../src/store.js';
import { explain } from '../src/explain.js';

// Google's libraries print technical warnings (e.g. while probing for a cloud
// server) that would only confuse people and agents; hide just those.
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w?.name === 'MetadataLookupWarning') return;
  console.error(`${w.name}: ${w.message}`);
});

// AH-0241: inside an AI job that runs as its own user, every command goes through the hub job broker,
// which runs it as the operator. That user has no database key of its own.
if (process.env.HUB_BROKER && process.env.HUB_BROKERED !== '1') {
  const { brokerClient } = await import('../src/broker.js');
  process.exitCode = await brokerClient(process.env.HUB_BROKER, process.argv.slice(2));
  setTimeout(() => process.exit(process.exitCode), 3000).unref();
} else {
  await main();
}

async function main() {
let hub;
let failed = false;
const getHub = () => (hub ??= new Hub(getDb(), { staleHours: Number(process.env.HUB_STALE_HOURS) || undefined }));

// When one of several parallel requests fails, the others fail too once the
// connection closes; the first error has already been explained, so stay quiet.
process.on('unhandledRejection', (e) => {
  if (failed || /has already been terminated/.test(e?.message || '')) return;
  console.error(explain(e));
  process.exitCode = 1;
});

let code = 0;
try {
  // dispatch: after a command that changes a task, start the next AI job (AH-0013). Off with HUB_NO_DISPATCH=1.
  await run(process.argv.slice(2), { getHub, dispatch: process.env.HUB_NO_DISPATCH !== '1' });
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
}
