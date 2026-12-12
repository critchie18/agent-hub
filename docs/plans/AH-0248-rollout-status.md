# AH-0248 · Correct the AH-0219 rollout history

Give operators an accurate account of what shipped and what still needs live verification. Edit only “Current plan and repository status” in [the AH-0219 plan](AH-0219-live-job-cap.md). Preserve the acceptance checklist. No runtime changes, job launches, loop changes or deployment.

1. Replace the future rollout wording with the pvm-ai rollout of #285 (`191ff4a`) on December 6, 2026 at 7:52 PM CT. Keep the CI results for #267 and #285.
2. Record what CI missed. With a job running, the Jobs check in `hub doctor` failed because `liveRun` called `os.hostname()` without importing `os` (AH-0244). The loop was paused. Link the import fix in [#299](https://github.com/critchie18/agent-hub/pull/299).
3. Recheck the AH-0219 and AH-0244 deployment records before editing. Cite a dated pvm-ai result for each verified check. Leave unverified checks pending, including separate-account acceptance held for AH-0312. A merged fix or a clean doctor check alone cannot establish that the job cap worked.

Checked the AH-0219 status and live checklist, both Hub histories, merge commits `191ff4a` and `9013cde`, the `src/store.js` diff in `2b18902`, and the OS/Node matrix in `.github/workflows/test.yml`. The [vendor terms log](../compliance/vendor-terms-log.md) permits the existing workflow for this documentation change, which adds no automation and changes no AI access, sign-in or billing.

**Go** for the documented history. Add a live pass date only when the results support it.
