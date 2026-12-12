# AH-0244 — Check doctor while a local job runs

Doctor should report a running local job without a Jobs check error. [PR #299](https://github.com/critchie18/agent-hub/pull/299) already imported `node:os` in `src/store.js`. Its no-options regression passed on main at `2c5f477` with `node --test --test-name-pattern=AH-0244 test/unit.test.js`.

## Remaining work

1. Add one CLI doctor case in `test/unit.test.js`. Use a connected in-memory hub with one open task leased to the test process on this host. Stub external probes and supply an empty process scan. Keep the real `liveRun` callback.
2. Require a nonempty process start token on Linux. A missing token skips hostname lookup, and a disconnected hub skips open tasks. Assert doctor counts the lease once and emits no Jobs check failure. Verify the test catches the original missing import in an isolated copy.
3. Run the focused tests and CI. Leave runtime code, caps, loop state and deployment unchanged.

## Feasibility

Checked the AH-0164 spec, `package.json`, `src/store.js`, the CLI and MCP callers, `src/jobs.js` and unit tests. Doctor passes open leases through the same no-options lookup. The test uses local fixtures only. Under `docs/compliance/vendor-terms-log.md` it needs no vendor session, AI launch or billing change.

**Go** for doctor regression coverage only.
