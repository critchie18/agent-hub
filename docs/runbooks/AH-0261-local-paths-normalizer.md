# AH-0261 • Deploy the local path ignore fix

[PR #422](https://github.com/critchie18/agent-hub/pull/422) changes how Hub checks and matches `tasks.localPathsIgnore`. No database migration or default setting change is needed.

## Before rollout

1. Confirm independent runbook review, green CI on the final PR revision, Casey's merge and Casey's deploy approval in `hub task show AH-0261 --agent codex` and GitHub. Stop if any are missing.
2. On each approved host, work in the **installation clone** (normally `~/agent-hub`). Run `git status -sb` and `git rev-parse HEAD`. Require clean main and save the old SHA per host for rollback. Record the merged commit from GitHub. Check that the release includes only approved changes.
3. Privately back up any existing `~/.agent-hub/config.json` before editing it. Inspect ignore entries containing dot segments. An entry like `~/tmp/../docs/` now suppresses reports under `~/docs/`. Remove unintended exclusions. Windows drive and UNC forms fold case. POSIX paths including `~/` retain case.

## Deploy and verify

Start with one approved host. Run `hub update --agent codex` and confirm `git rev-parse HEAD` in the installation clone matches the approved release. Stop on any error or mismatch. Restart any running Hub MCP clients and long-lived Hub processes after active jobs finish. For the README Linux user service use `systemctl --user restart agent-hub.service`.

Run these checks in the updated clone under the account that runs Hub.

```sh
node --test --test-name-pattern=AH-0261 test/unit.test.js
node --input-type=module -e "import {readConfig} from './src/config.js'; import {localPathSettings} from './src/local-paths.js'; localPathSettings(readConfig()); console.log('Settings OK')"
```

Expect three passing tests covering normalization, refused entries and matching, then `Settings OK`. The checks create no tasks. If validation reports a climb above home or a path covering or inside `~/.agent-hub/runs`, remove that entry or narrow it to a specific safe path outside runs. Repeat both checks. Keep the runs protection enabled.

Repeat on remaining approved hosts. If the online Hub is in scope, record its previous revision with `hub online status --agent codex` and confirm its corresponding source SHA is available before updating. From the verified installation run `hub online update --agent codex`, then `hub online status --agent codex`. Require a healthy service and a successful read-only task lookup through the online MCP connection. Record hosts, SHAs and results with `hub deployed AH-0261 "Verified local path normalization on approved targets" --agent codex` after all checks pass.

## Undo

Stop rollout on unresolved errors. Obtain Casey's approval for rollback. In each affected clean installation clone, replace OLD_SHA with its recorded pre-update commit and run the following commands individually, stopping on errors.

```sh
git switch --detach OLD_SHA
npm install
npm install -g .
git rev-parse HEAD
hub version --agent codex
```

Confirm the saved SHA and a working CLI. Restore the saved config if edited, preserving unrelated changes. Older versions can reject differently cased runs entries. Restart the same processes and run `hub doctor --agent codex` to check for local path setting errors. If online was updated, repeat the online update and status checks from the restored installation matching its previous source SHA. Record the rollback and failures on AH-0261. Leave the installation pinned until an approved fix is ready, then switch back to main before updating. No shared history rewrite or task data restore is needed.
