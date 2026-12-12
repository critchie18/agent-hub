# AH-0244 — Doctor reports one local job from its lease

[Approved plan](../plans/AH-0244-doctor-live-lease.md) · [Existing fix](https://github.com/critchie18/agent-hub/pull/299)

Add one CLI doctor test named with `AH-0244` in `test/unit.test.js`. When the process scan finds nothing, a fresh local lease for a running process must still appear exactly once in the Jobs group.

## Setup and checks

1. Run the real doctor command against an in-memory Hub. Stub external probes and return a successful local scan with no jobs or warnings. Verify the Hub Database check is `ok` with detail beginning `connected`. A disconnected doctor skips the open tasks and cannot exercise this case.
2. Supply exactly one open task with a fresh run for `codex`. Use the same clock for the lease and doctor, `process.pid`, `os.hostname()` and `procStartOf(process.pid)`. On Linux assert the token is nonempty before invoking doctor. A missing token bypasses hostname lookup. Elsewhere allow the native fallback and keep the output assertions. Keep the CLI callback and real `Hub.liveRun(run, now)` without overrides.
3. In the Jobs group require exactly one `ok` check labelled `Live jobs` whose entire detail equals `codex (<task ID>)`, substituting the fixture ID. This rejects `none running`, duplicates and wrong tasks. Reject any Jobs `fix` check, including `Check` with detail beginning `couldn't check live jobs:`. Inspect the Jobs output even if the command completes normally because doctor catches lookup exceptions.
4. Retain the existing no-options test. It checks a matching local process, a mismatched start token when available (dead), and a fresh remote lease (live).

## Proof during development

Run `node --test --test-name-pattern=AH-0244 test/unit.test.js` and require both cases to pass. On Linux repeat in an isolated copy after removing only the `node:os` import from `src/store.js`. Verify the new doctor case itself fails and its Jobs output shows `couldn't check live jobs: os is not defined`. Include the Jobs output in assertion diagnostics so the cause is visible.

Check the implementation diff contains only the unit test and require passing PR CI before leaving test. Use local fixtures throughout. Launch no AI, access no vendor account and leave runtime code, caps, loop state and deployment unchanged.
