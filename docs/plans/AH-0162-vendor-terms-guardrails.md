# AH-0162 Vendor terms guardrails

## Goal

Publish the verified December 2026 vendor terms review and track the five P0 guardrails through completion in Agent Hub. Prioritize protecting every vendor account, especially the Google account.

## Changes

- Retrieve the verified report from `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md` and commit it as `docs/research/terms-review-2026-12.md`, preserving its wording, findings, clauses, URLs, and verification date. Use the original report for the import. The source machine's copy is needed because the linked path is absent on this planning runner.
- Add a short **Vendor terms guardrails** section to the README's existing terms discussion and link it to the published report.
- Track the existing P0 children to done, each with its own review, PR, and CI.
  - **AH-0163 (F1)** Stop dispatch at vendor usage limits and enforce one account per AI.
  - **AH-0164 (F2)** Enforce configurable per-AI parallel-run caps.
  - **AH-0165 (F3)** Set Muse contributor mode and model-step limits explicitly, and bound CLI runs.
  - **AH-0166 (F4)** Use unmodified vendor binaries and stop reading credential-file contents.
  - **AH-0167 (F5)** Enforce the human merge and deploy approval gates.

## Out of scope

Runtime fixes, account and configuration changes, merges, and deployment are outside the umbrella documentation PR. The child tasks own implementation and tests. Casey merges the PRs and approves deploys.

## Verification

Compare the published report with the original, confirm any differences are formatting only, and check that the README link resolves. Run `git diff --check` and verify PR CI. Before closing AH-0162, confirm the documentation PR is merged and all five children are done in Agent Hub.
