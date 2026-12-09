# AH-0163 Usage-limit guardrails

## Goal

Stop Hub dispatch to Claude Code, Codex, Antigravity, Grok Build, or Muse Code as soon as its native CLI reports an exhausted quota. Keep each task intact and use one locally signed-in subscription account per AI per computer.

## Changes

- Use vendor-specific exit status, structured errors, or documented CLI diagnostics to identify quota exhaustion. Route Claude’s StopFailure hook through the same limit handling. Use supported usage sources already in `src/usage.js` and reuse the AH-0124 adapters if they land first. Use sanitized vendor fixtures and distinguish quota exhaustion from transient errors and model-generated text. Persist the outcome for detached jobs so dispatch can reconcile it after a restart.
- Record detected limits through `setOut` before releasing the run for redispatch. Preserve the latest documented reset among applicable exhausted windows and guard against stale results, check-ins, or `hub back` clearing the hold early. When the reset is unknown, keep the AI out until `hub usage` obtains fresh, complete readings for the applicable windows below the effective removal threshold. Use AH-0159's `removeAtPercent` once it lands; until then, use the existing `routing.maxUsedPercent` and per-AI `routing.reservePercent`, so this task doesn't wait on AH-0159. Missing or stale readings cannot clear the hold. Decide freshness with one shared helper that AH-0180 also uses, so "unknown reset" and "stale reading" can't diverge.
- Check the current out state at lease acquisition and before launch. Persist a shared retry count and next eligible time for unfinished task work so restarting the loop, reaping a lease, or cycling through vendors cannot restart the budget. Allow a configurable number of retries for ordinary retryable failures, defaulting to one, with exponential backoff. Keep the existing whole-task handoff to a different eligible vendor at the usage threshold, subject to the task lease and normal routing and review rules. Prevent concurrent duplicate launches and keep one task ID across handoffs.
- Use the existing local sign-in guard for launch eligibility and diagnostics. Refuse to launch if Hub configuration or supported native CLI status shows a second account or account-bearing profile configured for that AI on the computer. The spec names, for each of the five CLIs, the non-secret signal that shows this. Where a CLI has no such signal, `hub doctor` reports "can't tell" and launch isn't refused, so a false positive can't block every job. Keep a single sign-in context and never rotate accounts. Use vendor status and non-secret configuration, and leave credential files unopened. Register the retry count, backoff and second-account refusal in the `src/settings.js` registry with their defaults and rationale, list them in `docs/settings.md` and `docs/rules.md` (decision n-5gd6r), and update `hub help`, README, and the AH-0013 automated loop documentation with the recovery behavior.

## Out of scope

The parent [terms review](https://github.com/critchie18/agent-hub/pull/181), structured job reports (AH-0124), builder ranking (AH-0159), and the separate concurrency, job-cap, credential-handling, and merge guardrails (AH-0164 through AH-0167) have their own tasks. This phase delivers the plan.

## Verification

- Use fake CLIs for all five vendors with sanitized limit fixtures covering known and unknown resets, misleading ordinary output, and transient failures.
- Use a fake clock and the Firestore emulator to prove that launch blocks across dispatch entry points and concurrent processes, that check-ins and manual availability cannot clear an active limit early, and that stale, incomplete, or above-threshold usage cannot clear an unknown reset.
- Verify persistent retry limits and backoff across restarts and vendor cycles, whole-task handoff with one live lease, and refusal before spawn for a second account or profile. Run `npm test`, the Firestore emulator suite, and PR CI using fake CLIs and no vendor credentials.
