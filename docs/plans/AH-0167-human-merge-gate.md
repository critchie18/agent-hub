# AH-0167 — Human approval for merges and deploys

## Goal

Casey merges PRs and approves deploys. Delegated jobs can push task branches and open or update PRs. Deploy work waits for recorded human approval.

## Changes

1. **Settings and rules (AH-0247: regular settings, Casey's decision of 2026-12-06).** Register `process.humanMergeOnly` (default `true`), `github.autoMerge` (default `false`) and `process.humanDeployApproval` (default `true`) as regular hub settings with these safe defaults, not locked values. `hub config get|set|unset` can change them. hub doesn't refuse to start jobs because `~/.agent-hub/config.json` has a different value. Show each value, its default and its reason in `hub config`: Casey keeps merge and deploy oversight under Hub's process and the vendor obligations tracked by AH-0162 (Meta human oversight and confirmation, Antigravity and Anthropic operator responsibility).
   - Also register `github.protectedBranches` (default `["main", "master"]`) and `github.runnerIsolation` (`diagnostic` by default, `required` for enforced GitHub-side isolation).
   - **Who may change them.** Changing a gate toward its safe value is open to anyone:
     - `humanMergeOnly` `true`;
     - `autoMerge` `false`;
     - `humanDeployApproval` `true`;
     - adding a protected branch;
     - `runnerIsolation` `required`.

     Changing it toward its less safe value, through `hub config set` or `unset`, needs a person:
     - `humanMergeOnly` `false`;
     - `autoMerge` `true`;
     - `humanDeployApproval` `false`;
     - removing a protected branch;
     - `runnerIsolation` from `required` to `diagnostic`.

     It goes through the same `requireInteractivePerson` plus AH-0232 person check (`ctx.personCheck`) that `agents.<ai>.maxParallel` uses above 1. An `unset` that would leave a less safe value than the current one counts as less safe.
   - **Doctor.** `hub doctor` and `hub status` give a `fix` line whenever a gate's effective value is its less safe one, however it was changed. That covers direct edits of `config.json`, which bypass `hub config`. Invalid values are reported the same way and fall back to the safe default.
   - Extend the existing `src/settings.js` registry, `hub config`, `hub help`, `README.md`, `docs/settings.md` and `docs/rules.md`. Use compatible validation and initial gate entries if AH-0194's full schema or AH-0197's rules register changes are still pending. Each rule entry lists its key, its rationale, its command, its enforcement and its test.
2. **Preflight before leasing.** Share the refusal checks across `dispatch` before `hub.takeRun`, `explainQueue` (`hub run`), `hub ask`, and `localRunnerBlock`/`runnerConfigBlock`. Report the reason before leasing or spawning, with no `runFailed` record, `reviewBreaker` increment, or `runFailures` retry. Keep a synchronous check in `startJob` before `spawnFn` for direct callers. Validate effective config, runner arguments, and the trusted prompt wrapper strictly. Inspect structured task fields before serializing `<untrusted_task_data>`. Refuse actionable instructions to merge, enable auto-merge, or push protected branches. Allow prohibitions, guardrail work such as AH-0167, quoted and fenced examples, and historical review and handoff text that describes past work. Task data cannot change the trusted wrapper or its rules.
3. **Shared instructions and runner tools.** Add “never merge a pull request, never enable auto-merge, and never push directly to `main` or `master`” to `PROCESS_RULE`. Apply the rule and additional protected branches in `protocolText` (say “before the user merges”), `globalProtocolText`, `skillText`, `hub help process`, and all five runners' `jobPrompt`, `phasePrompt` (work and rework), and `reviewPrompt`. Extend Claude's `--disallowedTools` with `Bash(gh pr merge*)`, `Bash(gh * pr merge*)`, `Bash(gh api *pulls/*/merge*)`, `Bash(gh * api *pulls/*/merge*)`, `Bash(gh api *mergePullRequest*)`, `Bash(gh * api *mergePullRequest*)`, `Bash(gh api *enablePullRequestAutoMerge*)`, and `Bash(gh * api *enablePullRequestAutoMerge*)`. For each protected branch, generate `Bash(git push * <target>)` and `Bash(git push * <target> *)`, plus their `git * push` forms. Expand `<target>` to `<branch>`, `refs/heads/<branch>`, `*:<branch>`, and `*:refs/heads/<branch>`, with force-refspec variants where applicable. Verify the patterns against Claude's matching behavior and retain similarly named task branches. Cover implicit destinations and bulk pushes through the runner permission policy where a pattern cannot resolve the destination. Coordinate command and connector permissions with AH-0193 and update the existing exact Claude argument-slice assertion in `test/unit.test.js`.
4. **GitHub boundary.** Apply the local checks in every mode. Preserve the local `gh` sign-in in the default directory or `GH_CONFIG_DIR` and keep `GH_TOKEN`/`GITHUB_TOKEN` out of runner environments. In `diagnostic` mode, `hub doctor` reports the effective identity, ruleset coverage and bypasses, and whether GitHub independently prevents merges, auto-merge, and protected-branch pushes while permitting task-branch and PR work. A shared owner sign-in can retain merge rights despite Hub's local restrictions. In `required` mode, refuse delegated GitHub-write work before leasing when isolation is missing or unverified. Use asynchronous, cached, injectable probes, keyed to repository and credential context. Respect `HUB_GITHUB=off` by skipping GitHub probes. Keep synchronous `startJob` and fake-spawn unit and emulator tests free of live Git and GitHub probes.
5. **Deploy gate and docs.** Verify `needsDeployApproval` and `requireApprovals` in `src/store.js` across dispatch, `pickNext`, `claim`, `setPhase`, `done`, and `deployed`. Verify `takeRun` rechecks approval transactionally when a selected work or rework task becomes an unapproved deploy before leasing. Keep the person-only `hub task approve <id> deploy` path in `src/cli.js` with interactive confirmation. `needsDeployApproval` reads the effective `process.humanDeployApproval`. When a person has set it to `false`, deploy work doesn't wait for approval, and `hub doctor` shows the `fix` line from step 1 (AH-0247). Update `hub help`, `README.md`, `docs/settings.md`, and `docs/rules.md`. Correct the automatic deployment, deploy flow, and direct-to-main language in `docs/plans/AH-0013-automated-dev-loop.md`. Document `needsDeployApproval` and the pre-lease merge-gate refusal in `docs/specs/AH-0013-automated-dev-loop.md`.

## Out of scope

Importing the AH-0162 research report, F1–F4 implementation, changing GitHub accounts or live rulesets before Casey decides, and changing deployment after approval. The parent task owns publication of `docs/research/terms-review-2026-12.md` (F5 finding n-w9vw4).

## Tests

- Assert defaults and rationale in `hub config`; set and unset toward the safe value by anyone; set and unset toward the less safe value refused with `--agent`, `HUB_AGENT`, MCP or no TTY, and refused by the AH-0232 person check with a fake job ancestor, a sandbox and `HUB_RUN_ID`, but allowed for a person at a terminal; jobs still start when `config.json` holds a less safe value; a doctor and status `fix` line for each less safe effective value, including one written straight into `config.json`; branch and isolation validation, with invalid values falling back to the safe default; matching registry and documentation entries.
- Exercise every prompt path and Claude argument matching for CLI, REST, GraphQL, and protected push patterns. Check safe task-branch work, PR creation/update, AH-0167 itself, prohibitions, quoted examples, review history, and actionable requests in task data. Assert prohibited jobs take no lease, spawn no process, and leave review and work/rework failure counters unchanged. Test direct `startJob` with fake spawn.
- Use injected Git/GitHub probes for shared owner, verified isolation, missing or unverified isolation, cache behavior, and `HUB_GITHUB=off`. Use read-only checks or a disposable repository to verify GitHub permissions.
- Exercise the literal `deploy` argument with `--agent`, mixed-case `HUB_AGENT` values, MCP, independently non-TTY stdin and stderr, negative confirmation and EOF. Assert each refusal leaves approval unwritten. Verify affirmative confirmation, queue behavior, and transactional lease refusal on a stale candidate for both work and rework.
- Run `npm test` and the Firestore emulator suite in CI.
