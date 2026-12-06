# AH-0183 Headless review permissions

## Goal

Let unattended reviewers record a verdict through Agent Hub. After #200, Grok followed the shared instructions to call `hub_search` and was denied. Antigravity could read the repository and job instructions, but its transcript showed a denial for the installed Agent Hub skill.

## Changes

- Use the documented `reviewTools` setting for both the review prompt and each supported review runner's allow list. Include `hub_search` by default, require `hub_claim` and `hub_task_review`, and accept only read-only additions.
- Use the documented `agents.antigravity.reviewReadPaths` setting for extra read grants. Default to the installed Agent Hub skill directory and validate overrides. Preserve access to the repository and job instructions, with write, shell, unsandboxed, and URL access denied.
- Use native vendor CLIs with local subscription sign-ins and narrowly scoped permissions.

## Out of scope

Muse remains a triage and research runner. Antigravity work jobs (AH-0184), PR diffs and linked artifacts (AH-0190), and settings diagnostics (AH-0194) are separate tasks. Unparking AH-0014 and enabling the loop are operator actions that require Casey's approval.

## Verification

- Test the review prompt and shared routine against each supported runner's review arguments. Cover default and custom tool lists, mandatory verdict tools, invalid tools and read paths, and the Antigravity skill grant. Run `npm test` and check CI.
- Require a real unattended review on pvm-ai from Claude, Codex, Antigravity, and Grok. Each run must record a verdict through Agent Hub without permission bypasses.

[PR #222](https://github.com/critchie18/agent-hub/pull/222) merged the implementation. Its description records the green CI result and the four live verdicts from AH-0199 and AH-0200. A subsequent loop trial reached separate PR and artifact access gaps tracked in AH-0190.
