# AH-0180 — Enforce usage caps when readings go stale

## Goal

Refresh Claude's quota snapshot from Hub-launched work and reviews, and enforce configured caps when a usage source goes quiet. Preserve the existing 30% Claude reserve and 90% overall cap when configured. An unavailable reading must never be treated as zero usage.

## Changes

- Start Claude jobs with the native CLI's `--output-format stream-json --verbose`. Consume the structured stream through an observer that survives the dispatcher's exit and preserves the job's lease, error and process-liveness behavior. Extract only top-level `rate_limit_event` metadata. Keep raw stdout, stderr, prompts, tool payloads and credentials out of the observer's logs and snapshot. Preserve a useful job log with fixed lifecycle and failure messages. [Claude headless CLI docs](https://code.claude.com/docs/en/headless)
- Reuse the status-line snapshot format and a shared atomic writer. Validate the 5-hour and weekly windows, convert finite utilization in 0–1 to percentages, and retain valid reset times and the actual observation time. The observed `unifiedWindows` field is undocumented. Fall back to top-level `utilization` and `resetsAt` for a recognized `rateLimitType`. Keep partial readings visible and enforce any known threshold breach. Claude needs fresh coverage of both windows to pass a configured cap. Missing or malformed events never extend freshness, an older observation never replaces newer data, and a partial update never refreshes a different window. [Claude Code issue #91857](https://github.com/anthropics/claude-code/issues/91857)
- Add a validated Claude policy under routing settings. Default to waiting for fresh usage from a Claude Code interactive session or job. Offer an explicit opt-in to refresh with a single bounded native CLI turn from an isolated non-project directory with hooks and tools disabled. Only probe an otherwise eligible Claude candidate on the local runner after subscription sign-in checks and with no known usage hold. Share one probe across candidates, persist a cooldown across dispatches, and keep waiting if the probe fails or the reading stays incomplete. Usage reports and queue inspections stay passive.
- Apply the same missing-reading rule to all five vendors. Codex's app-server and Antigravity's usage JSON can be read on demand. Grok's native route may omit the account percentage, and Muse may omit usage in a new window. Wait for usable readings for each of those agents when a cap applies. For an uncapped agent, retain fallback ordering and surface the missing reading. An unavailable candidate can yield to an otherwise eligible different vendor under the existing routing and review rules.
- Preserve stale, missing, partial and expired-window reasons through candidate selection. Show the hold or fallback in `hub run` and `hub usage`, with consistent status and queue explanations. Document the setting, default, probe cost and recovery steps in README settings and Hub help.

## Out of scope

Generic job-report schemas and vendor adapter redesign (AH-0124), cross-runner admission (AH-0177), and broader vendor rate-limit error handling (AH-0163). Use only locally signed-in native CLIs. No subscription calls in CI or cloud and no deployment in this phase.

## Verification

Use fake vendor CLIs and a controlled clock. Cover complete, partial, missing, malformed, and unrelated events, top-level fallback, chunked output, detached completion, concurrent status-line writes, and the absence of raw payloads from logs and snapshots. Test fresh, stale and reset readings, the exact reserve and cap boundaries, and capped and uncapped routing for all five vendors. Exercise work, review and rework selection, skip reasons, one opt-in probe with cooldown, and no probes for guarded or held runners. Run `npm test` and GitHub CI.
