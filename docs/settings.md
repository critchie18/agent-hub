# Local settings

Agent Hub reads settings from `~/.agent-hub/config.json`. Use `hub config list` to show the settings managed by the CLI and whether their values are default or custom.

## `agents.<ai>.maxParallel`

| Keys | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `agents.claude.maxParallel`, `agents.codex.maxParallel`, `agents.antigravity.maxParallel`, `agents.grok.maxParallel`, `agents.muse.maxParallel` | Integers 1 and 2 | 1 | Per AI on this computer, across projects |

```sh
hub config get agents.muse.maxParallel
hub config set agents.muse.maxParallel 2
hub config unset agents.muse.maxParallel
```

Setting 2 requires a person's local interactive terminal. Reads and restoring 1 are available to automation. Changes save a timestamped copy under `~/.agent-hub/backups/` and record the change in `~/.agent-hub/config-audit.jsonl`. Lowering the cap leaves running jobs in place until they exit.

Malformed entries use the default and appear in `hub agents`, `hub status`, and `hub doctor`. The cap applies alongside `maxJobs` and the one-writer-per-folder limit. Turning off either legacy counting switch, `jobs.countProcesses` or `jobs.countUnregistered`, leaves versioned reservations in the capacity count.

See the [enforcement rule](rules.md) and [AH-0164 spec](specs/AH-0164-per-ai-parallel-cap.md).
