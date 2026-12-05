# AH-0147 Sign-in availability

## Goal

Make local runner availability agree with the subscription sign-in guard across agent listing, unattended routing, reviewer selection, and diagnostics. A runner that fails the guard should be excluded before selection, with a fixed reason such as `grok: not signed in`.

## Changes

- In `src/signin-guard.js`, share a short-lived local cache of classified `checkCliSignIn` results and the reason mapping from `runnerGuardBlock`. Reuse the existing probes and deduplicate in-flight checks. Scope reuse to the local runner and its environment, and cache only classified results. Keep normal results for at most a few minutes and retry unknown results sooner. Preserve the current fail-closed meaning of unknown, the existing CI/cloud probe skip, and immediate config and API-key environment checks. Agree on the expiry with #152 so a transient result clears on a fresh probe without masking a real sign-out.
- In `src/dispatch.js`, supply guard results before `nextJob` selects eligible workers or reviewers, including the `rankAgents` eligibility filter in `src/routing.js`. Keep the launch guard and its existing config checks. Use the same reasons in `guardSkipped` and `explainQueue`. The current post-selection probe can make an automatic reviewer fall back, but explicitly assigned or returned work stays queued. Preserve that assignment and tell the operator why it is waiting. Allow a configured reviewer that fails the guard to fall back to an eligible reviewer other than the author, or report why the review waits. Verify that `preferredReviewer` and `reviewRestriction` in `src/store.js` still permit that fallback through its dispatch lease without changing remote or manual claim policy.
- In `src/cli.js`, use the shared assessment for `agents`/`fmtAgent`, `ask`, `run`, and `status`. Today the listing formats shared usage state, `ask` checks installation and runner config, and `explainQueue` only sees task-level blockers. Show local sign-in availability in text and structured output while preserving shared usage state and assignment. `src/mcp.js` delegates `hub_agents` to the same CLI command.
- In `src/doctor.js`, replace `runDoctor`'s private sign-in memoization with the shared assessment. Compute the Headless sign-in unattended verdict from the effective guard result so a failed check shows `no` and its reason. Preserve the existing fixes and diagnostics. Use the fixed-text approach in `src/usage.js`'s `cliReason` as a reference for wording.

## Scope

This covers local sign-in eligibility for unattended jobs. Broader preflight (#52), diagnosing Grok's idle-start false alarm (#152), vendor probe parsing changes, and changes to installed CLIs or their sign-ins are outside scope. Reuse the existing read-only probes without model requests.

## Verification

- Extend `test/unit.test.js` with a fake-CLI matrix for Claude, Codex, Antigravity, Grok, and Muse covering signed-out, API-key, unknown, and subscription outputs. Assert agreement across the guard, CLI/MCP agent listing, routing, reviewer selection, and Doctor. Retain existing guard and Doctor assertions, including API-key environment and CI/cloud probe-skipping coverage.
- Test that a preferred signed-out runner is excluded before selection, that assigned and returned work reports its wait in `ask`, `run`, and `status`, and that a configured review falls back or gives a reason when no reviewer is eligible. Use a fake clock and probe counter to check reuse, expiry, and recovery. Keep the explicit Grok sign-out fixtures and Muse subscription regression.
- Extend the `hub ask` and fallback-reviewer coverage in `test/firestore.test.js` to verify the assignment and lease paths. Run `npm test` and the Firestore emulator suite with fake CLIs, then check the PR matrix.
