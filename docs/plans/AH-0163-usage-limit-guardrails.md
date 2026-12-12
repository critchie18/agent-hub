# AH-0163 Usage-limit guardrails

## Goal

Stop Hub dispatch to Claude Code, Codex, Antigravity, Grok Build, or Muse Code as soon as its native CLI reports an exhausted quota. Keep each task intact and use one locally signed-in subscription account per AI per computer.

## Changes

- Use vendor-specific exit status, structured errors, or documented CLI diagnostics to identify quota exhaustion. Route Claude’s StopFailure hook through the same limit handling. Use supported usage sources already in `src/usage.js` and reuse the AH-0124 adapters if they land first. Use sanitized vendor fixtures and distinguish quota exhaustion from transient errors and model-generated text. Persist the outcome for detached jobs so dispatch can reconcile it after a restart.
- Record detected limits through `setOut` before releasing the run for redispatch. Preserve the latest documented reset among applicable exhausted windows and guard against stale results, check-ins, or `hub back` clearing the hold early. For an unknown reset, require `hub usage` to obtain complete readings observed after the hold began, strictly below the lowest applicable ceiling. Use `routing.maxUsedPercent` and `100 - routing.reservePercent[ai]` when configured, then incorporate AH-0159's effective `removeAtPercent` when available. Keep the hold if no ceiling applies. Share one window freshness and coverage helper in `src/usage.js` with [AH-0180](AH-0180-claude-usage.md). Both consumers use the same observation timestamps, TTL, reset expiry and required-window checks. A partial update cannot refresh another window. Hold recovery adds the post-hold observation requirement to those shared checks.
- Check the current out state at lease acquisition and before launch. Persist a shared retry count and next eligible time for unfinished task work so restarting the loop, reaping a lease, or cycling through vendors cannot restart the budget. Allow a configurable number of retries for ordinary retryable failures, defaulting to one, with exponential backoff. Keep the existing whole-task handoff to a different eligible vendor at the usage threshold, subject to the task lease and normal routing and review rules. Prevent concurrent duplicate launches and keep one task ID across handoffs.
- Use the local sign-in guard to refuse a second explicitly configured subscription account or two positively verified, distinct account-bearing profiles on the same computer. Check only contexts already declared in Hub's runner configuration. Keep one execution context and never rotate accounts. Leave credential files unopened and report only the verdict. When status cannot establish a second account or profile, `hub doctor` reports `can't tell` and the existing sign-in checks still apply. A path override, alias, workspace setting, or API-key presence alone cannot establish a second subscription.
- Register `jobs.maxRetries` (nonnegative integer, default 1), `jobs.retryBackoffMs` (positive integer, default 60,000), and `agents.<ai>.accountPolicy` (`singleSubscription`, the default and only supported policy) in `src/settings.js`. Validate bounds so the retry budget and exponential delay remain finite. Document the defaults, rationale and recovery in `docs/settings.md`, `docs/rules.md`, `hub help`, README and the AH-0013 automated loop documentation (decision n-5gd6r).

### Non-secret account evidence by CLI

| CLI | Signal and limit |
| --- | --- |
| Claude Code | `claude auth status` JSON can verify a subscription sign-in in each declared `CLAUDE_CONFIG_DIR` context. Require distinct resolved auth contexts and positive sign-in in both before refusing. One status result describes one context. [Anthropic CLI reference](https://code.claude.com/docs/en/cli-reference) |
| Codex | Native app-server `account/read` with `refreshToken: false` reports the current ChatGPT account in each declared `CODEX_HOME`. Compare the account identity in memory when present, or require confirmed subscription sign-in in two distinct auth stores to establish a second account-bearing profile. `codex login status` alone supplies the sign-in method. [OpenAI app-server reference](https://learn.chatgpt.com/docs/app-server#1-check-auth-state) |
| Antigravity | `agy login --status` indicates whether the current context is signed in. Current Hub probes can report plan or usage. These signals provide no account inventory or proof of distinct auth stores. Use the explicit Hub configuration check and report `can't tell` otherwise. [Antigravity CLI releases](https://github.com/google-antigravity/antigravity-cli/releases) |
| Grok Build | `grok models` can show the active subscription, and `GROK_HOME` alone is a path selector. No supported status output in the plan establishes a second account-bearing context. Use the explicit Hub configuration check and report `can't tell` otherwise. [Grok Build authentication](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/02-authentication.md) |
| Muse Code | `muse usage` describes the current allowance. Its output has no account or profile inventory. Use the explicit Hub configuration check and report `can't tell` otherwise. [Muse Code SDK](https://github.com/meta-models/muse-code-sdk) |

## Out of scope

The parent [terms review](https://github.com/critchie18/agent-hub/pull/181), structured job reports (AH-0124), builder ranking (AH-0159), and the separate concurrency, job-cap, credential-handling, and merge guardrails (AH-0164 through AH-0167) have their own tasks. This phase delivers the plan.

## Verification

- Use fake CLIs for all five vendors with sanitized limit fixtures covering known and unknown resets, misleading ordinary output, and transient failures.
- Use a fake clock and the Firestore emulator to prove that launch blocks across dispatch entry points and concurrent processes, that check-ins and manual availability cannot clear an active limit early, and that stale, incomplete, or above-threshold usage cannot clear an unknown reset.
- Verify persistent retry limits and backoff across restarts and vendor cycles, and whole-task handoff with one live lease. Test refusal before spawn on positive evidence, `can't tell` for single-context or unsupported status, and correct handling of duplicate and aliased paths. Run `npm test`, the Firestore emulator suite, and PR CI using fake CLIs and no vendor credentials.
