# AH-0161 — Muse task routing and dispatch explanations

## Goal

Give Muse a configurable triage and research lane and show why each ready task that dispatch passes over is waiting.

## Changes

- Add `research` alongside `triage` in task creation, `hub ask`, and the MCP schemas. Set Muse's automatic task kinds to triage and research through the defaults for local agent config. Give those jobs a configurable lane with one slot per computer outside the shared `maxJobs` limit and the folder writer lock. Run them read-only in the shared checkout or isolate their writes in a separate worktree. Let findings and reports close without cross-AI review, and preserve review and approval gates for work that leads to a code change or deploy.
- Apply agent eligibility before all automatic selection, including default claims, `devRunner`, fallback order, reviewer preferences and ranking, and all three AH-0159 builder modes. Muse can take other work only when explicitly directed by the user. Keep an explicit assignee pinned when busy, unavailable, or usage-blocked, and report the reason. Keep AH-0159's rerouting for review-returned work without an explicit user assignment. Reuse AH-0159's configurable 80% review-only and 90% removal defaults. The task history records that the former 40% local Muse reserve was already removed.
- Use the same scheduling checks for dispatch and read-only queue reporting. Return a task ID and reason for every ready task passed over, including a full lane, folder lock, busy or blocked assignee, no eligible runner or reviewer, and launch or lease failures. Print reasons in `hub run`, loop output, and `hub status`, even when another job starts. Update the AH-0013 plan and spec and `hub help`.

## Out of scope

Live config changes, new vendor usage collection, and the underlying builder ranking and usage thresholds owned by AH-0159.

## Tests

Reproduce the AH-0160 queue with fake usage, runners, and leases. Verify research and triage can run with shared slots full and a writer active, a second Muse job waits, and the lane leaves shared capacity available. Cover both CLI and MCP creation, direct closure under review gates, explicit assignments and reviewer direction, usage thresholds and resume, exclusion from every automatic builder and reviewer path, and matching wait reasons in dispatch and status. Run `npm test`, the Firestore emulator suite, and PR CI.
