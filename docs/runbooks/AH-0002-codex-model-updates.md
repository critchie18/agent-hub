# AH-0002 · Codex model updates

Agent Hub updates the default Codex CLI model for the current OS user during `hub setup-agents`, which also runs during `hub update`. It picks the highest numeric version of Sol or Astra from Codex’s local `models_cache*.json` files, with Sol winning a tie. Codex maintains those files. Hidden models and unreadable or malformed cache files are skipped.

GPT-6.2 Sol and GPT-6.2 Astra use the model IDs `gpt-6.2-sol` and `gpt-6.2-astra`. For a one-session override, run `codex --model gpt-6.2-sol` or `codex --model gpt-6.2-astra`.

## Deploy

1. On each computer and user account that should receive the update, use the same `CODEX_HOME` as the target Codex CLI. If `CODEX_HOME` is unset or empty, the directory is `~/.codex` (`%USERPROFILE%\.codex` on Windows). Before updating, back up `config.toml` locally and record its top-level `model` value, or record that it was absent. The top-level setting appears before the first TOML table header.
2. Open Codex CLI under that account so it can populate or refresh its model cache. Then run `hub update` from a normal terminal. This pulls the local Agent Hub installation and runs `setup-agents` even when Hub is already up to date. The installed revision must include commit `8dd5da6`.
3. If the update reports that setup failed, fix the reported issue and rerun `hub setup-agents` to see its detailed output. Use the same command to apply a refreshed cache later. Start a fresh Codex session after applying the update.

This is a per-user CLI configuration change. A hosted Agent Hub deployment is unnecessary.

## Verify

Run `hub doctor` in the same terminal environment and find **Codex model** in **Setup**. Check the top-level `model` in `config.toml` against the value you recorded.

| Doctor result | Expected configuration or action |
| --- | --- |
| `[ok]` with a model slug | The top-level value is already at least as preferred as the cache candidate. A newer configured model can produce this result even with an older cache. Use the slug shown by `doctor` or in `config.toml` to verify the configured value. |
| `[--]` with `your choice` | The existing model is outside the Sol/Astra families. Confirm that the configured value matches the one you recorded. |
| `[--]` with `Codex hasn't listed its models yet` | Hub found no eligible model. Run Codex CLI again, confirm the cache in the same Codex home has a visible Sol/Astra entry, and rerun `hub setup-agents` followed by `hub doctor`. |
| `[fix]` with `not set` or an older model | Run `hub setup-agents` and recheck. If `[fix]` persists, inspect its output and verify the Codex home and write access to `config.toml`. |
| No **Codex model** row | Confirm the active Hub revision includes `8dd5da6` and that `codex` is available on `PATH` in that terminal. |

For an initial rollout, confirm that a missing default is added or an older Sol/Astra default is upgraded when an eligible candidate exists. If the saved config has profile-specific `model` values, compare those lines to the backup as well. Running `hub setup-agents` again with the same cache should leave the model value stable.

## Roll back

1. Pause `hub setup-agents` and `hub update` on the affected account, including any scheduled runs. Both can reapply the model selection. The current implementation has no dedicated switch to disable this feature.
2. In `config.toml`, restore the old top-level `model` value from the backup. If Hub added the setting, remove that top-level line. Edit just that line so changes made to other settings since deployment survive.
3. Start a fresh Codex session and verify the restored default. `hub doctor` can report `[fix]` for an intentionally restored older Sol/Astra value or a removed default when the cache contains an eligible model. Keep setup and updates paused for that account for as long as the rollback is needed.
