# AH-0313 · Measure every hub job

Casey reported 76 attempts on AH-0243 in one night. A current lease and a failure counter cannot explain which attempts advanced work or why the rest stopped. Keep one Firestore document per hub job so the same questions can be answered across computers. Leave live status (AH-0016), scheduling, limit detection fixes and historical log imports out of scope.

## Approach

1. Create the record by run ID in the lease transaction. Count attempts atomically per task and phase. Snapshot project, task, phase, role, workflow, AI, model, effort, kind and trigger (loop, handoff, review request or person). Capture ready, start and end times for queue wait and duration. Distinguish failed launches from started jobs.
2. Correlate task events and process exit by ID even after the lease clears. Finalize once, reconcile abandoned runs and prevent late callbacks from changing another attempt. Classify advancement, handoff, review pass/changes/fail, permission block, usage limit with reset, crash, kill, timeout or no-op. Preserve unknowns when evidence is missing. Keep exit code and a single safe reason selected by matching final output to approved phrases. Never upload raw text, transcripts or secrets.
3. Freeze phase before/after and link commits, PR, CI and the next review to the relevant work by revision and run ID. Allow delayed results to fill missing fields once. Capture timestamped before/after hub usage percentages per window and native CLI token counts when available. Flag stale, reset or overlapping windows and exclude ambiguous deltas from cost estimates.
4. Add a project and date bounded `hub report runs` and equivalent MCP tool. Show waste and success by AI and kind, usage per completed phase, writer/reviewer pass rates, phase time, repeat bursts and limit hits. Show missing data and denominators. Expose history and all new controls (retention days and optional fields) on AH-0171's settings page. Bound Firestore reads and prune expired completed records in batches.
5. Test with synthetic runs including duplicate exits, lost workers, late reviews, secret-bearing output, resets and a 76-attempt burst. Verify report totals across interfaces, project isolation and expiry boundaries.

## Feasibility checked

- `src/dispatch.js`, `src/store.js` and `src/runs.js` already provide run IDs, transactional leases and start/failure/pause hooks. The main risk is losing successful outcomes when task actions release leases early.
- `docs/plans/AH-0016-job-status.md`, `src/reports.js`, `src/commands.js`, `src/settings.js` and `src/shared-settings.js` establish the status, workflow report and shared configuration patterns.
- `src/usage.js` and `docs/compliance/vendor-terms-log.md` support a passive approach. Reuse permitted hub readings and existing native output only. Add no AI calls, credential access, billing changes or retries. Preserve vendor restrictions and stop at limits.

**Go.** Existing hub events support useful measurements even when a vendor provides no usage figures.
