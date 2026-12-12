# AH-0261 • Deploy the local path ignore fix

[PR #422](https://github.com/critchie18/agent-hub/pull/422) changes how Hub checks and matches `tasks.localPathsIgnore`. No database migration or default setting change is needed.

## Before rollout

1. Confirm independent runbook review, green CI on the final PR revision, Casey's merge and Casey's deploy approval in `hub task show AH-0261` and GitHub. Stop if any are missing.
2. On each approved host, work in the **installation clone** (normally `~/agent-hub`). Run `git status -sb` and `git rev-parse HEAD`. Require clean main and save the old SHA per host for rollback. Record the merged commit from GitHub. Check that the release includes only approved changes.
3. Privately back up any existing `~/.agent-hub/config.json` before editing it. Inspect ignore entries containing dot segments. An entry like `~/tmp/../docs/` now suppresses reports under `~/docs/`. Remove unintended exclusions. Windows drive and UNC forms fold case. POSIX paths including `~/` retain case.

4. On Linux, check ~/.agent-hub/server.json for `"server": true`. On these servers confirm `sudo cat /opt/agent-hub/.hub-commit` matches the saved SHA. Resolve any drift before proceeding.
5. For an approved online update, set PROJECT and REGION in your shell from config.json fields `projectId` and `onlineRegion` (default `us-central1`). Save the output of both commands. Confirm the ready revision receives 100% of traffic. Stop for a split or different target and preserve the original routing. Health reports package version only.

```sh
PREV_REVISION=$(gcloud run services describe agent-hub --region "$REGION" --project "$PROJECT" --format="value(status.latestReadyRevisionName)")
echo "$PREV_REVISION"
gcloud run services describe agent-hub --region "$REGION" --project "$PROJECT" --format="yaml(status.traffic)"
```

## Deploy and verify

Start with one approved host. Stop on errors or SHA mismatches. Before installing or rolling back, run `hub pause` on job hosts and wait for active jobs to finish. Leave previously paused hosts paused.

- Standard install. Run `hub update`. For a Linux user service run `systemctl --user restart agent-hub.service`.
- Linux server. As the operator in the installation clone run `AGENT_HUB_DIR="$PWD" bash install.sh --server`. Only the installer refreshes the root-owned /opt/agent-hub copy. Check the installer succeeded and `sudo cat /opt/agent-hub/.hub-commit` matches the target SHA. Run `sudo systemctl restart agent-hub-broker.service agent-hub.service` and require both active with `sudo systemctl is-active agent-hub-broker.service agent-hub.service`.

Confirm `git rev-parse HEAD` matches the approved release. Restart running Hub MCP clients and other long-lived Hub processes.

Run these checks in the updated clone under the account that runs Hub.

```sh
node --test --test-name-pattern=AH-0261 test/unit.test.js
node --input-type=module -e "import fs from 'node:fs'; import {configPath} from './src/config.js'; import {localPathSettings} from './src/local-paths.js'; const file=configPath(); localPathSettings(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : null); console.log('Settings OK')"
hub doctor
```

Expect three passing tests covering normalization, refused entries and matching, then `Settings OK` and no new doctor failures or path setting errors. The checks create no tasks. If validation reports a climb above home or a path covering or inside `~/.agent-hub/runs`, remove that entry or narrow it to a specific safe path outside runs. Correct any JSON syntax errors and repeat all checks. Keep the runs protection enabled.

After verification run `hub resume` wherever you paused jobs. Repeat on remaining approved hosts. For approved online targets run `hub online update` from the verified installation, then `hub online status`. Recheck traffic and require the new revision at 100%, healthy status and a successful read-only task lookup through online MCP. Record hosts, SHAs, revisions and results in the task. Substitute your agent name in `hub deployed AH-0261 "Verified local path normalization on approved targets" --agent <your-agent>` after all checks pass.

## Undo

Stop rollout on unresolved errors. Obtain Casey's approval for rollback. If online changed, use the saved values to return traffic to the previous revision.

```sh
gcloud run services update-traffic agent-hub --region "$REGION" --project "$PROJECT" --to-revisions "$PREV_REVISION=100"
hub online status
```

Recheck traffic for 100% on the saved revision and repeat the online MCP lookup. Pause and drain jobs as above. In each affected clean installation clone, replace OLD_SHA with its recorded pre-update commit and run the following commands individually, stopping on errors.

```sh
git switch --detach OLD_SHA
npm install
npm install -g .
git rev-parse HEAD
hub version
```

Confirm the saved SHA and a working CLI. Restore the saved config if edited, preserving unrelated changes. Older versions can reject differently cased runs entries. On Linux servers repeat the installer and both system service commands above against OLD_SHA. Detached HEAD has no upstream, so the installer may report that it could not pull. Verify both the clone and /opt commit still equal OLD_SHA. On user-service hosts repeat the user restart. Restart other Hub processes and run `hub doctor` to check for local path setting errors. Run `hub resume` on hosts you paused once verified. Record the rollback and failures on AH-0261. Leave the installation pinned until an approved fix is ready, then switch back to main before updating. No shared history rewrite or task data restore is needed.
