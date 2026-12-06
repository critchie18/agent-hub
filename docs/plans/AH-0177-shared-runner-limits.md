# AH-0177 Shared runner limits

## Goal

Enforce one concurrency and usage policy per AI across all projects and runners sharing a Firestore database. Keep the second runner's dispatch off until the shared guard is deployed and verified. See #197, #168, #173, #174, #167, and #163.

## Changes

- Add validated shared dispatch settings for allowed runner identities, per-AI concurrency (default one), usage thresholds (80% review-only, 90% unavailable), per-AI overrides, and heartbeat and lease timing. Retain Claude's 30% reserve and apply the strictest applicable limit. Use the existing settings conventions and document defaults, overrides, and rollout in settings docs, README, and help. Local pause and capacity settings can further restrict a runner.
- Reuse the daemon/tick heartbeat for a shared registry keyed by stable runner identity. Check allowlist membership and heartbeat at admission for every launch path, including interactive dispatch and immediate `hub ask`. Missing or invalid shared settings and an unavailable database block dispatch. Bootstrap with the existing approved runner after draining and disabling old dispatchers so a mixed-version rollout cannot bypass the guard.
- Extend `takeRun` to acquire the task lease and reserve capacity atomically against a shared per-AI record. Recheck runner eligibility, capacity, and usage holds in that transaction. Bind the reservation to a unique run token. Release it on verified process exit or failed launch, with token checks so delayed cleanup cannot free a replacement's slot. Keep capacity reserved while a process is still exiting, even after the task advances. Use a renewable lease and bounded local process-tree shutdown on lease loss. Recover stale reservations only after the prior process is confirmed stopped or its enforced shutdown deadline has passed. A stale heartbeat alone cannot establish that a child exited.
- Share normalized native CLI usage windows and explicit usage-limit holds across runners. Use the strictest fresh observation for each window and preserve holds through their known reset, or until fresh evidence clears an unknown-reset hold under AH-0163. Missing or stale data cannot clear a hold or bypass an applicable reserve. Coordinate with AH-0159 for threshold semantics, AH-0163 for limit detection and resets, and AH-0164 for cap configuration.
- Show the runner and task holding each slot and actionable wait reasons in `hub status` and `hub run` output, including JSON. Report allowlist, stale heartbeat, cap and usage blocks.

## Out of scope

Provisioning another VM, enabling production dispatch, changing vendor sign-in or quota collection, adding accounts, and splitting work to gain allowance.

## Verification

Use the Firestore emulator with two simulated runners, fake CLI processes, and a controlled clock. Race for the last slot across different tasks and projects. Assert one spawn and no duplicate task lease. Cover failed launch, completion before process exit, stale recovery, a separate live child when the heartbeat stops, and late cleanup after replacement. Assert that unlisted or revoked runners cannot launch via tick or interactive dispatch. Verify shared review-only and removal boundaries, Claude's reserve, conflicting or stale observations, reset behavior, config validation, and slot and wait output. Run the existing unit and emulator suites in CI.
