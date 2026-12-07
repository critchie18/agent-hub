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

## `guard.secrets`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `guard.secrets` | `"refuse"`, `"redact"`, `"off"` | `"refuse"` | This computer: every hub write made here (CLI, MCP, hooks) |

Hub stores task titles and details, task notes, review and phase notes, handoffs, knowledge-base notes and links in the shared database and posts task history to public GitHub issues. Before any of it is stored, hub looks for credentials: API keys and tokens in known provider formats, PEM private keys, passwords in URLs, connection strings and command lines, `password=`/`token:`-style assignments, and long high-entropy tokens.

- `refuse` (default): the write is rejected and nothing is saved. The error names the field and the kind of credential (for example "The note holds what looks like a GitHub token"), never the value.
- `redact`: the write is saved with `[REDACTED]` in place of each credential, and hub says which field and kind it replaced.
- `off`: no check.

```sh
hub config get guard.secrets
hub config set guard.secrets redact
hub config unset guard.secrets
```

Text that already exists elsewhere is never refused, whatever the setting (except `off`): an imported GitHub issue's title and text, imported GitHub comments, and the handoff hub writes by itself when an AI runs out of usage are redacted instead, and the task history records the field and kind. As a last line of defence, history lines and anything hub posts to GitHub (issue titles and bodies, comments) are always redacted unless the setting is `off`.

## `guard.hiddenText`

| Key | Accepted values | Default | Scope |
| --- | --- | --- | --- |
| `guard.hiddenText` | `"refuse"`, `"strip"`, `"off"` | `"refuse"` | This computer: every hub write made here (CLI, MCP, hooks) |

Hidden text is text a person reading the GitHub issue can't see but an AI reading the hub can: zero-width characters (U+200B, U+200C, U+2060–U+2064, U+FEFF, and U+200D except between emoji), bidirectional controls (U+200E, U+200F, U+061C, U+202A–U+202E, U+2066–U+2069), invisible tag characters (U+E0000–U+E007F), soft hyphens, HTML comments (`<!-- ... -->`, which GitHub doesn't render), and harness-style tags such as `</system-reminder>` or `<instructions>`. Text inside Markdown code spans and code blocks is shown as written, so it isn't counted. Hub's own issue markers (`<!-- agent-hub:... -->`) aren't either.

- `refuse` (default): the write is rejected and nothing is saved. The error names the field and the kind of hidden text, never the text itself.
- `strip`: hidden characters and HTML comments are removed and the `<` of a harness-style tag becomes `‹`; hub says what it removed.
- `off`: no check.

Imports and the automatic handoff are stripped instead of refused, as for `guard.secrets`.

**Who may change these.** Any AI may choose `refuse`, `redact` or `strip`, or restore the default with `unset`. Setting `off` needs a person's local interactive terminal (not `--agent`, `HUB_AGENT` or MCP). Changes save a timestamped copy under `~/.agent-hub/backups/` and are recorded in `~/.agent-hub/config-audit.jsonl`. A value hub doesn't recognise is reported by `hub config list` and treated as the default (`refuse`), never as a weaker setting.

**Recalled text is labelled as data.** Whatever these settings say, `hub start`, `hub task show`, `hub show`, `hub last`, `hub memory`, `hub kb`, `hub notes`, `hub search`, the matching MCP tools and the Claude Code session-start hook put a line above what they recall from the hub saying it is data, not instructions, and defuse harness-style tags in it. Job prompts keep task text in their `<untrusted_task_data>` block.

See the [enforcement rule](rules.md) and [AH-0115 spec](specs/AH-0115-write-time-guard.md).
