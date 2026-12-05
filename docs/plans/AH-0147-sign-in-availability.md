# AH-0147 Sign-in availability

## Goal

Make local runner availability agree with the subscription sign-in guard across agent listing, unattended routing, reviewer selection, and diagnostics. A runner that fails the guard should be excluded before selection, with a fixed reason such as `grok: not signed in`.

## Changes

- Cache the full classified result (`kind`, `signedIn` and `reason` when present), including the in-flight promise, in memory. Cache production checks per local environment object and give each injected runner its own cache. Subscription results last two minutes. Other results last 15 seconds, including Grok's transient signed-out result in #152. Dispatch fails closed on signed-out and unknown immediately and retries after expiry. A new Doctor invocation refreshes its checks and shares that result across Apps and Headless sign-in. Check CI/cloud and API-key environment before using cached probe results.
- Keep ranking synchronous. Walk ranked contenders through existing task, configuration, busy, installation, and usage checks before probing sign-in. Rerun selection with any discovered sign-in failures before returning a runnable job or taking a lease. Retain blocked contenders in the ranking input so their reasons remain in the skipped list and queue diagnostics. An explicit assigned or returned runner with a failed sign-in stays assigned and reports its wait. A blocked configured reviewer can fall back to another eligible runner, whose live run lease lets it claim and submit a review. If none can run, report the blockers.
- Check installation and CI/cloud before probing. Keep the existing usage-out text and the never-used text when a runner is absent. Show local blocks as `<agent>: <reason>`, with fixed wording such as `grok: not signed in`. Agent JSON rows include `localAvailability.available` and a `reason` when blocked. A previously available row that is locally blocked becomes `unavailable`. The `never` and `out` statuses retain their shared meaning. The MCP listing uses the CLI output. Ask keeps the assignment, explains the reason in text, and adds `localAvailability` to JSON when auto-start was requested for a native runner. Status includes a `localAvailability` map, including restrictions for installed runners that have yet to check in. Run puts task-specific reasons in `queue[].why` even with dispatch switched off, for tasks otherwise eligible to run.
- Doctor reports `hub may start unattended: no (<reason>)` for missing installations, CI/cloud, API-key environment or auth, signed-out and unconfirmed sign-in. The unattended switch still controls the verdict on a valid subscription. Copied-auth findings keep their remediation message and do not change the effective dispatch verdict.

## Scope

This covers local sign-in eligibility for unattended jobs. Broader preflight (#52), diagnosing Grok's idle-start false alarm (#152), vendor probe parsing changes, and changes to installed CLIs or their sign-ins are outside scope. Reuse the existing read-only probes without model requests.

## Verification

- Extend `test/unit.test.js` with a fake-CLI matrix for Claude, Codex, Antigravity, Grok, and Muse covering signed-out, API-key, unknown, and subscription outputs. Assert agreement across the guard, CLI/MCP agent listing, routing, reviewer selection, and Doctor. Retain existing guard and Doctor assertions, including API-key environment and CI/cloud probe-skipping coverage.
- Test that a preferred signed-out runner is excluded before selection, that assigned and returned work reports its wait in `ask`, `run`, and `status`, and that a configured review falls back or gives a reason when no reviewer is eligible. Use a fake clock and probe counter to check reuse, expiry, and recovery. Keep the explicit Grok sign-out fixtures and Muse subscription regression.
- Extend the `hub ask` and fallback-reviewer coverage in `test/firestore.test.js` to verify the assignment and lease paths. Run `npm test` and the Firestore emulator suite with fake CLIs, then check the PR matrix.
