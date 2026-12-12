# AH-0159 — Choose builders by available usage

## Goal

Start unattended work on an eligible builder when capacity is available. Default to the AI with the most measured usage remaining, preserve the owner's usage reserve, and keep reviews independent of the builder's model family.

## Changes

- Add `builderSelection` to local config. `headroom` (default) ranks eligible builders by their least remaining active quota window and breaks ties by fallback order. `fixed` tries `devRunner` first, then the fallback list. `order` follows that list directly. Explicit `hub ask` assignments keep their target. Review-returned work prefers its prior builder while eligible, then uses the configured selection if that builder is busy or over its usage limit. Keep dispatch guards and project write locks in force. Apply eligibility before ranking: the `unattended` switches, Muse never builds or reviews (Casey's project rules, 2026-12-09), and Grok does no reviews (Casey, 2026-12-08). No AI that is ineligible can be ranked in by headroom.
- Resolve `reviewOnlyAtPercent` (80) and `removeAtPercent` (90) from global defaults and optional per-AI overrides in one config validator. Reject invalid modes, runners, or effective pairs outside `0 ≤ review-only < removal ≤ 100`. Preserve existing `routing.maxUsedPercent` and per-AI `routing.reservePercent` as additional caps so upgrading cannot loosen an owner's reserve.
- Refresh account usage before selection, through a per-vendor cache with a minimum interval, so dispatch passes reuse a fresh reading instead of calling the Codex app server or `agy usage` every time. Apply the thresholds to each tracked window and require projected usage, including the estimated job cost, to stay below the relevant limit. Only reviews are eligible at the review-only tier, and neither kind is eligible at the removal tier. Use conservative configurable cost estimates when history is unavailable and consume [#106](https://github.com/critchie18/agent-hub/issues/106) estimates when available. Hold on stale or missing usage, with the documented Claude reset exception. Let in-flight jobs finish.
- Use the effective model family for review eligibility, building on #106's model-family work. Hold work that needs review if no eligible independent reviewer is available. Share selection rules and wait reasons between dispatch and queue reporting. Register `builderSelection`, `reviewOnlyAtPercent`, `removeAtPercent`, the cost estimates and the refresh interval in the `src/settings.js` registry with defaults and rationale, and list them in `docs/settings.md` (decision n-5gd6r). Update the AH-0013 plan and spec, `hub help`, and usage status output.

## Out of scope

The [#158 settings panel and shared settings storage](https://github.com/critchie18/agent-hub/issues/158), new vendor telemetry, and #106's usage-history storage and overshoot reporting.

## Tests

Use fake runners, usage, and clocks to cover all modes, tie-breaking, explicit assignments, busy and usage-blocked rework, invalid config, legacy caps, both quota boundaries, projected cost, stale and reset windows, and same-family exclusion even across different CLIs. Verify dispatch and queue reasons agree and unknown usage produces a wait. Run `npm test` and the PR's CI.

## Feasibility and risks

- Checked the AH-0013 spec, `src/dispatch.js` and `src/routing.js`. Dispatch already passes usage and job kind to the ranker, which applies reserve caps. The main risk is that primary roles reorder builders or hold rework for a busy AI. Test conflicting preferences in all three modes.
- Checked `src/settings.js` and `docs/settings.md`. Keep `agents.<ai>.kinds` binding. For automatic builder selection, let the selected mode determine order after eligibility checks. Preserve role preferences for reviewers. Show the limiting window and retry time when cached data delays work.
- Checked the December 11 vendor status in `docs/compliance/vendor-terms-log.md`. Only the choice among already permitted local CLI jobs changes. Keep each user's existing sign-in, concurrency limits and usage checks. Stop at plan limits with no paid fallback.

**Go** to specification using the existing dispatch and usage paths.
