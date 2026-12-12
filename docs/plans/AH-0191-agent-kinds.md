# AH-0191 — Verify configurable job kinds for every AI

Casey's December 6 revision supersedes the original Muse exception. Keep
`agents.<ai>.kinds` as the single eligibility rule. Muse defaults to triage
and research, other AIs to all five kinds. Refuse an out-of-scope `hub ask`
with the reason. Only Casey can widen the setting at a terminal.

## Evidence and scope

PRs #345 and #347 already implemented the core rule. On main at 2c5f477
I checked `docs/settings.md`, `src/agent-kinds.js`, `src/settings.js`,
`src/dispatch.js`, `src/store.js` and `src/cli.js`. All three tests matching
AH-0191 in `test/unit.test.js` passed, including the all-others-out case.
The December 10 entries in `docs/compliance/vendor-terms-log.md` describe
the restriction and Meta's subscription limits. Verification needs only
fake runners and local fixtures. It changes no sign-in, usage or billing
and requires no live Muse calls.

## Remaining work and risks

1. Map existing tests to each path. Exercise defaults and a restricted
   second AI through config get/set, invalid input, doctor and status.
2. Check claims, ask, work, rework, runbook, configured and preferred
   reviewers, fallback ranking and final launch. With every eligible AI
   out, leave the job waiting. Confirm allowed triage and research still run.
3. Compare `explainQueue`, `hub run` and `hub task show` for the same
   refusal, including when another AI wins. A filtered candidate can
   disappear without explanation. Add regression tests and fix only
   demonstrated gaps. Run unit tests, Firestore emulator tests and PR CI.

Keep AH-0161's separate slot and broader queue reporting in that task.
Reuse this eligibility check there. AH-0165 owns Contributor mode and
run caps. Neither requires a second job policy here.

**Go** for a coverage audit and any proven gaps.
