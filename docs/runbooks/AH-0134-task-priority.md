# AH-0134 · Task priority and GitHub labels

`hub task priority <id> 0|1|2|3` changes the priority of an open task. For a GitHub-linked project, the next successful push makes the linked issue carry the matching P0–P3 label and posts the change to its history. [Issue #130](https://github.com/critchie18/agent-hub/issues/130) was implemented in [PR #138](https://github.com/critchie18/agent-hub/pull/138), merged as `de5d12b`.

## Deploy

1. Wait for the runbook review and the user's deploy approval for AH-0134. Verify that the source includes `de5d12b` and that CI passed. Record the currently installed revision with `hub version` on the computers being updated.
2. Run `hub update` on the computers that run Hub or sync GitHub for the project. If Hub was installed from an npm package without its Git checkout, run `npm ci` and `npm install -g .` from the approved source checkout. Confirm `hub help` lists `hub task priority`. Restart any long-running Hub MCP or sync processes so they use the updated code. Update the computers that sync GitHub before enabling the online tool, since those computers apply deferred changes.
3. If the project uses the hosted Hub, record the currently serving Cloud Run revision and traffic percentages for the `agent-hub` service in its configured Firebase project and region. From the updated Hub installation, run `hub online update`, then check `hub online status`. Confirm traffic reaches the newly deployed revision and that an authenticated MCP client lists `hub_task_priority` after reconnecting. Several commits can share the same package version, so health and the version number alone do not identify the deployment.

Cloud Run and local Hub use the existing Firestore data. This change needs no data migration.

## Verify

Use an open test task that is already bound to an issue in a test repository. In its project folder, run `hub github status` to confirm the repository and `hub task show <id>` to record its priority, phase, claim, review and approval state. Record the issue's existing labels. For a test task initially at P2, run:

```bash
hub task priority <id> 1 --note "AH-0134 rollout verification"
hub task show <id>
gh issue view <issue-number> --repo <owner/repo> --json labels,comments
```

Expect P1 on the task and a history entry containing `P2 -> P1` and the reason. The issue should carry P1 as its only priority label, retain its other labels, and show the priority change in a Hub comment. Verify the task's phase, claim, review and approval state against the baseline. The command itself starts no jobs. Running it again at P1 should say the task is already P1 and add no history or GitHub comment. Restore the test task's previous priority with the same command and verify both sides again.

For an online change, a deferred push, or a GitHub error, run `hub github sync` from the linked project on an updated computer with a local `gh` sign-in and GitHub sync enabled. Check `hub github status` for pending pushes, then recheck the labels and comment. Address any sync warning and retry the sync. Repeating a same-priority command does not retry the push.

The triage updates identified in issue #130 are separate from the smoke test. Before applying them, check each current task and issue together. The recorded targets are AH-0114 / #117 → P1, AH-0115 / #118 → P1, and AH-0118 / #121 → P3.

## Roll back

1. Stop issuing priority changes while rolling back. For any priority changes that also need undoing, use the updated CLI to set the affected open tasks back to the priorities recorded before the change. Add a rollback reason, sync from an updated computer, and verify the task history and GitHub labels before downgrading. A code rollback leaves stored priorities, labels and history in place.
2. If the online deployment needs an immediate rollback, restore the recorded traffic allocation for the previous revision(s) in Cloud Run and verify `hub online status` and the MCP tool list against that revision. For a single revision that previously served all traffic, use:

   ```bash
   gcloud run services update-traffic agent-hub --project=<firebase-project> \
     --region=<region> --to-revisions=<previous-revision>=100
   ```
3. For a lasting code rollback, revert implementation commit `1dbc692` on a branch based on current `main`, resolve any later changes through the normal review and CI process, and have the user merge the revert PR. Run `hub update` on the affected computers, restart their Hub processes, and run `hub online update` if the hosted service is in use. Verify that the help and MCP tool list reflect the reverted revision and that the project can still read tasks and sync GitHub.
