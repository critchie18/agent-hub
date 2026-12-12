# AH-0178 · Headless reviews and the review failure breaker

[PR #200](https://github.com/critchie18/agent-hub/pull/200) delivered the [AH-0176 fix](https://github.com/critchie18/agent-hub/issues/195). The first merged revision containing it is `27676ec`.

## Verify the existing installation first

At review time, `pvm-ai` already ran `9013cde`, which includes `27676ec`. Check `hub version` and `hub doctor`. In the active Hub installation checkout, run `git merge-base --is-ancestor 27676ec HEAD`. Exit 0 confirms the fix is present. Skip the update and go directly to **Verify**. If Git reports an error, resolve the checkout or history problem before drawing a conclusion.

## Deployment reference for older installations

Use these steps only when the ancestry check exits 1 on a local dispatcher. The hosted hub does not dispatch native AI CLIs.

1. Wait for the runbook review and the operator's approval through `hub task approve AH-0178 deploy`. Check the task with `hub task show AH-0178`. Use each runner's existing local subscription sign-in.
2. Start with one dispatcher. Record `hub version`, the active installation checkout and branch, `hub loop status`, and `hub daemon status` on each target. Keep other dispatchers paused during the pilot and let active jobs finish before updating. Use `hub pause "AH-0178 rollout"` on each target and stop a running Hub daemon with `hub daemon stop`. A running daemon must be restarted to load the updated code.
3. Run `hub update` and verify `hub version` and `hub doctor` on the pilot. In its installation checkout, `git merge-base --is-ancestor 27676ec HEAD` must exit 0. The version number alone can miss the change. Resolve any MCP setup problem and confirm that the runners in use have a local `agent-hub` MCP registration and pass the headless sign-in checks. Restart any persistent MCP client session that still holds an older server process.
4. Leave the retry settings at their defaults for the initial rollout unless the deployment calls for overrides. The top-level settings live in `~/.agent-hub/config.json` or `$HUB_HOME/config.json` when `HUB_HOME` is set. Use consistent settings across dispatchers connected to the same Hub database.

   | Setting | Default | Effect |
   | --- | --- | --- |
   | `maxRetries` | `1` | A nonnegative integer. A task parks after `maxRetries + 1` jobs end without advancing it. A phase parks after `maxRetries + 2` fail verdicts. |
   | `reviewFailureBreaker` | `3` | An integer from 1 to 1000. After failures on this many distinct tasks in a row, Hub stops dispatching reviews to that AI. The breaker is shared across tasks and dispatchers in the same database. Work jobs remain eligible. |

   A recorded verdict clears a streak while the breaker is closed. An open breaker requires a person to clear it. Invalid settings fall back to the defaults.
5. Verify the pilot before updating the other dispatchers. Restore a target's previously running daemon with its prior options once the CLI is verified. Resume dispatch only where it was previously intended and the operator has approved it. Leave project loops that were already off in that state.

## Verify

- On the dispatcher, use `hub status` and `hub task show <id>` to check for an open breaker, a parked task, or a pending review. For a queue report without launching jobs, use `HUB_NO_DISPATCH=1 hub run` in a POSIX shell. In PowerShell, set `$env:HUB_NO_DISPATCH = '1'` for the check and restore its prior value afterward. Run these checks from the project folder.
- With operator approval and dispatch already running, observe one eligible, low-risk **automated review job** for each active reviewer, **Codex and Antigravity only**. Use normally scheduled jobs. If either has no eligible job, record that check as pending and leave dispatch settings unchanged. Verify that the job reads an artifact and records the verdict through `hub_task_review`. Check the job log reported by Hub and the task's **Reviews** and **History** for the assigned AI's verdict. On a pass, confirm that the review gate clears and the expected phase is reached. A verdict printed only in the runner log is a failed smoke check. Use fake CLI tests for all other runners.
- Check the PR's Tests workflow for the Firestore emulator results. To reproduce locally, use a clean test environment with Node.js and Java 21, no native AI CLIs on `PATH`, and `HUB_AGENT` unset. From the checkout, run `npm ci`, `npm test`, and the emulator command used by CI.

  ```sh
  npx --yes firebase-tools@15.37.0 emulators:exec --only firestore --project demo-agent-hub "node --test test/unit.test.js test/firestore.test.js"
  ```

  The cases in [the Firestore suite](../../test/firestore.test.js) cover parking after the configured failed-run count, counting distinct failed tasks, clearing a closed streak on a verdict, reporting the open breaker, and restoring eligibility after a person resets it. The ordinary test run skips those cases when no emulator is running. Use the emulator for deliberate failures.
- For a live failure, pause the affected dispatcher and compare the log with `hub task show <id>`. A parked task's history records why, and the next GitHub sync sends that history to its linked issue, if any. An open breaker names the AI, the last task and reason, and the reset command. Once the underlying issue is fixed, a person can run `hub review-reset <ai>` in an interactive terminal without `--agent` or `HUB_AGENT`. Confirm the breaker warning clears and watch the next eligible review. A breaker reset does not unpark a task. For a task parked after failed runs, an eligible AI can claim it by ID and finish the review manually. To requeue it instead, have that AI release it after claiming it, with dispatch paused until the cause is fixed. For a phase parked after fail verdicts, use the question Hub opened to decide whether to retry, change the approach, or drop it.
- Record the deployed revision, the verified dispatchers, and the review task IDs with `hub deployed AH-0178 "…"` after deploy approval and successful verification.

## Roll back

1. Confirm operator approval and identify the previous known-good revision from the installation history. If that revision is unknown, stop before switching versions. Pause the affected dispatchers, let current jobs finish, and stop their Hub daemons. Keep dispatch paused while a pre-fix version is in service, since it can reproduce the original permission and retry failures.
2. In each active installation checkout, confirm the worktree is clean. Use `git switch --detach <previous-commit>` to restore the revision captured before the update, then run `npm ci` from that checkout. Check `hub version` and `hub doctor` through the installed command. If it resolves to a different copy, reinstall the launcher from the restored checkout with `npm install -g .` and check the version again. Restart persistent MCP sessions to pick up the restored code. Keep automatic updates paused while pinned. To return to the update path, switch back to the recorded branch and run `hub update`.
3. Restore only the two retry settings if they were edited as part of rollout. A CLI rollback leaves shared task history, review verdicts, failure counters, and breaker records in Firestore. Keep that history. An older CLI ignores the breaker, and a later upgrade can expose it again. Use the interactive reset on a fixed CLI after investigating the failure. Verify the restored revision and Hub connection, then record the rollback on AH-0178.
