# AH-0244 — Verify doctor’s live job count

[PR #402](https://github.com/critchie18/agent-hub/pull/402) adds one regression test and documentation. [PR #299](https://github.com/critchie18/agent-hub/pull/299) already shipped the hostname fix and the direct lease test. There is no runtime rollout, migration or restart. Leave job limits and loop settings unchanged.

## Release and verify

1. Check that the independent runbook review passed and `gh pr checks 402` shows green CI for the latest commit. Only Casey merges. Before recording deployment, confirm Casey has approved deploy in the AH-0244 task history and `gh pr view 402 --json state` reports `MERGED`.
2. From a clean Linux checkout with Node 24 or 26 and project dependencies installed, run these commands from the repository root. Stop if any command fails.

   ```sh
   git fetch origin main
   git switch --detach origin/main
   git merge-base --is-ancestor "$(gh pr view 402 --json mergeCommit --jq .mergeCommit.oid)" HEAD
   git rev-parse HEAD
   node --test --test-name-pattern=AH-0244 test/unit.test.js
   ```

3. Require two passes and zero failures or skips. The direct test checks liveRun without options. The doctor test uses the test process and an in-memory lease, so no real job is needed. It asserts one successful Live jobs entry with detail `codex (AH-9244)` and no Jobs fix. Linux exercises hostname lookup via the process start token.
4. Return with `git switch -`. Record the tested SHA and result on AH-0244. After approval and successful verification, record the test-only release with Hub’s deployed command.

## Failure and rollback

If verification fails, save the SHA and test diagnostics on AH-0244 and stop release sign-off. If Jobs reports `couldn't check live jobs: os is not defined`, check the `node:os` import in `src/store.js` and route the regression to development. Removing coverage cannot fix that error.

Before merge, hold #402. After merge, if the new test itself is faulty and must be withdrawn, start a rollback branch from current origin/main under a Hub task. Remove only the test named `hub doctor counts one live local lease once in Jobs, with no check error (AH-0244)` in `test/unit.test.js`. Keep the direct test and runtime fix. Repeat the command above and expect one passing liveRun test. Check the diff for unrelated edits, submit a PR for independent review and green CI, and leave the merge to Casey. Verify the same single pass on merged main. No service rollback is needed.
