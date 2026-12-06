# AH-0167 — Human approval for merges and deploys

## Goal

Casey retains exclusive control over PR merges and deploy approvals. Delegated jobs can push task branches and open or update PRs. A deploy job can proceed after the existing human approval.

## Changes

- Put the merge, auto-merge, and direct `main` or `master` push prohibitions in the shared instructions for all five runners, including one-off work, phase work, rework, and review. Extend Claude's `--disallowedTools` rules to block `gh pr merge` and GitHub API mutations for merging PRs or enabling auto-merge.
- Validate effective runner settings from `~/.agent-hub/config.json` and the instructions the job would receive at the shared launch boundary, before spawning. Refuse jobs that enable auto-merge and show the reason in dispatch. Treat task data as untrusted and check actionable merge instructions without blocking prohibitions, quoted examples, or work on the guardrails themselves. Keep the human gate mandatory and use configuration for project-specific settings.
- Specify the GitHub-side permission boundary. Runner instruction and command restrictions supplement that boundary. Verify that the runner can push a task branch and manage its PR while GitHub rejects merges, auto-merge, and protected-branch pushes under the runner's access. Check ruleset bypasses and credential isolation from Casey's merge-capable sign-in. If that boundary cannot be verified, block delegated GitHub-write work and record any account or repository permission decision in Agent Hub.
- Verify the existing `hub task approve <id> deploy` gate for AI callers and interactive confirmation. Update `hub help`, the README, and the AH-0013 automated-loop documentation with the resulting workflow.

## Out of scope

The AH-0162 report import, F1–F4 guardrails, and changes to the deployment process after approval.

## Tests

- Cover all five runners and all prompt paths, Claude's CLI/API restrictions, and launch refusal for enabling config or instructions. Use a fake spawn to assert refusal starts no process. Cover allowed task-branch and PR work, including documentation and negative examples.
- Assert deploy approval rejects `--agent`, `HUB_AGENT`, and MCP before writing approval. Retain the interactive yes/no tests and verify deploy dispatch waits for recorded approval.
- Run `npm test` and the Firestore emulator suite in CI. Verify GitHub permissions through ruleset and credential checks or a disposable repository that mirrors the rules. Keep live task PRs and protected branches out of mutation tests.

Basis: the AH-0162 F5 finding in Agent Hub (n-w9vw4). The parent task owns publication of `docs/research/terms-review-2026-12.md`.
