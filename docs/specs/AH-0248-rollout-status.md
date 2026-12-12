# AH-0248 — Spec: record the AH-0219 rollout history and AH-0244 live regression

[Approved plan](../plans/AH-0248-rollout-status.md) · [Target document](../plans/AH-0219-live-job-cap.md)

## Goal and scope

Update only the `## Current plan and repository status` section of [docs/plans/AH-0219-live-job-cap.md](../plans/AH-0219-live-job-cap.md) so operators have an accurate record of the December 6, 2026 `pvm-ai` rollout of PR `#285`, the live `AH-0244` regression that CI missed, the import fix in PR `#299`, and the current evidence-backed state of live `pvm-ai` acceptance.

Out of scope:
- Editing `## Original plan and review findings` or anything below it in `docs/plans/AH-0219-live-job-cap.md` (including `### Acceptance (live, Grok, on pvm-ai, loop on)` and all four checklist items).
- Any runtime code, test, script, README, or `docs/compliance/vendor-terms-log.md` edits.
- Launching AI jobs, changing project loop or computer pause state, or deploying to `pvm-ai`.

## Required document changes

All edits apply strictly to `## Current plan and repository status` in `docs/plans/AH-0219-live-job-cap.md`:

1. **B1 — Section-only edit boundary.** Modify only lines between `## Current plan and repository status` and `## Original plan and review findings`. Leave the rest of `docs/plans/AH-0219-live-job-cap.md` byte-for-byte unchanged, preserving all four live acceptance checklist items verbatim.
2. **B2 — Replace stale future-rollout wording and record the `pvm-ai` rollout.** Remove the stale sentence `"Live rollout remains a separate step."` Record that PR [#285](https://github.com/critchie18/agent-hub/pull/285) (merge commit `191ff4a`, including the AH-0219 live-job-cap implementation from [#267](https://github.com/critchie18/agent-hub/pull/267) and AH-0164 integration) was deployed to `pvm-ai` on **December 6, 2026 at 7:52 PM CT**.
3. **B3 — Preserve existing Goal, Changes, Scope references, and CI results.** Keep the existing **Goal** statement, **Changes** summary and links (`#267`, `#285`, and `../specs/AH-0219-live-job-cap.md`), one-computer **Scope** references (`AH-0177`, `AH-0224`, `AH-0196`), and the **Verification** CI facts (Firestore emulator regression, AH-0164 supervised stand-in check, and passing GitHub Actions OS/Node matrices for both `#267` and `#285`), while making clear that CI did not catch the live regression.
4. **B4 — Record the live `AH-0244` regression, incident containment, and PR `#299` fix.** Record all four incident facts accurately:
   - **Live discovery:** Found on `pvm-ai` immediately after the 7:52 PM CT rollout while a Codex job was running.
   - **Observed failure and cause:** `hub doctor`'s `Jobs` check failed (`couldn't check live jobs: os is not defined`) because `Hub.liveRun` in `src/store.js` called `os.hostname()` without importing `os` (affecting callers that pass no options when a live local lease has `procStart` and `computer` set).
   - **Containment wording:** State that the project loop was **turned off at 7:55 PM CT** until the fix shipped (per the `AH-0244` incident record). Do not describe this as a computer-level `hub pause`, which is a distinct state from `hub loop off`.
   - **Fix link:** Link PR [#299](https://github.com/critchie18/agent-hub/pull/299) (merge commit `9013cde`, `src/store.js` `import os from 'node:os'` in `2b18902`) as the import fix (noting that it fixed the missing import and added direct `liveRun` coverage, without claiming it verified the live job cap).
5. **B5 — Evidence-gated live acceptance status.** Before making the `dev` edit, recheck `hub task show AH-0219`, `hub task show AH-0244`, `hub task show AH-0312`, and `hub show n-bppnu`:
   - Report a live acceptance check as passed **only** if Hub deployment/incident records contain a dated `pvm-ai` observation verifying that specific check, and cite that date in the status text.
   - Leave every unverified live acceptance check explicitly **pending**.
   - Keep separate-account (`jobs.runAs = hub-ai`) live acceptance explicitly **pending / held for `AH-0312`** (finding `n-bppnu`: operator-UID process scan on Linux excludes `root` `sudo` and `hub-ai` runner processes) unless `AH-0312` has shipped and been verified live on `pvm-ai` with a dated record.
6. **B6 — Docs-only PR diff and no operational side effects.** In `dev`, change only `docs/plans/AH-0219-live-job-cap.md` (alongside the task's plan and spec docs already on the branch). Touch no runtime code, tests, scripts, README, or compliance log, and perform no job launches, loop or pause changes, or deployments.
7. **B7 — Markdown, link, and CI hygiene.** Keep all relative and GitHub PR links valid, leave no whitespace/diff issues, and require green PR CI before moving past review.

## Edge cases and accuracy guardrails

- **Merged PRs or green CI are not live acceptance.** Merged PRs (`#267`, `#285`, `#299`) or open/merged follow-ups (`#401`, `#402`), green GitHub Actions matrices, or a clean `hub doctor` run alone never establish that the AH-0219 live job cap worked on `pvm-ai`.
- **No dated live pass exists yet (expected baseline).** As of the spec check on 2026-12-12, `AH-0219` and `AH-0244` are both in `deploy` awaiting approval with no recorded `deployed` sign-off or dated live acceptance pass, and `AH-0312` is open in `planning`. Unless new dated `pvm-ai` evidence is recorded before `dev` runs, the status section must report no live acceptance checks passed yet and keep separate-account acceptance held pending `AH-0312`.
- **Partial live evidence.** If dated `pvm-ai` evidence lands for a subset of the four checklist items before `dev` runs, cite the date only for those specific verified items and explicitly keep the remaining items pending.
- **Loop off vs computer pause.** Use `"loop turned off at 7:55 PM CT"` (matching `AH-0244`'s incident record) rather than `"loop was paused"`, so operators do not conflate project `hub loop off` with computer-level `hub pause`.

## Verification checks

Every behavior (B1–B7) must pass its check during `dev` and review:

| Check | Verifies | Procedure and pass condition |
|---|---|---|
| **C1 — Diff boundary** | B1 | Run `git diff origin/main...HEAD -- docs/plans/AH-0219-live-job-cap.md` (or inspect the equivalent copied PR patch). Confirm the diff for `docs/plans/AH-0219-live-job-cap.md` is nonempty. Judge changed (`+`/`-`) lines only—ignoring unchanged hunk context lines, which may include the adjacent `## Original plan and review findings` heading: every added or removed line lies strictly between `## Current plan and repository status` and `## Original plan and review findings`, with zero changed lines in `## Original plan and review findings` or `### Acceptance (live, Grok, on pvm-ai, loop on)` (all four checklist bullets unchanged). |
| **C2 — Rollout record** | B2 | Run `rg -n "Live rollout remains a separate step" docs/plans/AH-0219-live-job-cap.md` and confirm exit code 1 (no matches). Confirm the updated status section explicitly states that `#285` (`191ff4a`) was deployed to `pvm-ai` on December 6, 2026 (or `2026-12-06`) at `7:52 PM CT`. |
| **C3 — Preserved status facts** | B3 | Confirm `## Current plan and repository status` still contains the **Goal** summary, **Changes** links (`#267`, `#285`, `../specs/AH-0219-live-job-cap.md`), **Scope** references (`AH-0177`, `AH-0224`, `AH-0196`), and **Verification** notes that the emulator regression, AH-0164 stand-in check, and GitHub Actions OS/Node matrices passed for `#267` and `#285` while noting CI missed `AH-0244`. |
| **C4 — AH-0244 incident and fix accuracy** | B4 | Cross-check the updated section against `hub task show AH-0244` and `git show --stat 191ff4a 9013cde 2b18902`. Confirm it names `AH-0244`, `hub doctor` (`Jobs` check), the failure (`couldn't check live jobs: os is not defined`), the cause (`liveRun` in `src/store.js` calling `os.hostname()` without importing `os`), project loop turned off at `7:55 PM CT` (without describing it as computer-level `hub pause`), and links `https://github.com/critchie18/agent-hub/pull/299` (`9013cde`). |
| **C5 — Live acceptance evidence audit** | B5 | Run `hub task show AH-0219`, `hub task show AH-0244`, `hub task show AH-0312`, and `hub show n-bppnu` immediately before editing, and record what was found in the `dev` phase note. Confirm that: (a) no acceptance check is marked passed without a matching dated `pvm-ai` observation in Hub records; (b) merged PRs, CI passes, and clean `hub doctor` output are not cited as live job-cap passes; (c) unverified checks remain explicitly pending; and (d) separate-account acceptance remains held pending `AH-0312` unless `AH-0312` is resolved and verified live on `pvm-ai`. |
| **C6 — Docs-only scope and no operational side effects** | B6 | Run `git diff --name-only origin/main...HEAD` (or inspect the equivalent PR changed-file list). Confirm only `docs/plans/AH-0248-rollout-status.md`, `docs/specs/AH-0248-rollout-status.md`, and `docs/plans/AH-0219-live-job-cap.md` are modified, with zero changes under `src/`, `test/`, `scripts/`, `README.md`, or `docs/compliance/`. Also confirm an explicit `dev` phase or task note stating that no AI jobs were launched, no project loop or computer pause settings were changed, and no deployment was performed during the edit. |
| **C7 — Links, whitespace, and CI** | B7 | Run `git diff --check origin/main...HEAD` (must exit 0; or inspect the equivalent copied PR patch for whitespace errors and conflict markers). Confirm `docs/specs/AH-0219-live-job-cap.md` exists for the relative link and all GitHub PR URLs (`#267`, `#285`, `#299`) match the merged PRs. Confirm `gh pr checks` on the linked AH-0248 PR shows all required GitHub Actions checks passing on the head commit. |
