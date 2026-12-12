# AH-0203 spec: task links that point to one computer's files

Built from `docs/plans/AH-0203-local-path-links.md` (planning review PASS, Grok, 2026-12-06, at bf2c07f), with Grok's two non-blocking points: (a) ignore entries that cover `~/` or `~/.agent-hub/runs/` are refused; (b) the README says the online hub uses the defaults.

## Settings (`~/.agent-hub/config.json`)
- `tasks.localPaths`: `"warn"` (default), `"refuse"` or `"off"`.
- `tasks.localPathsIgnore`: a list of paths, default `["~/.agent-hub/config.json"]`. Entries ending in `/` cover a folder. An entry that covers `~/` or `~/.agent-hub/runs/`, or is inside `~/.agent-hub/runs/` (after home forms are written as `~`), is refused (AH-0216). AH-0261 amends this: `.`/`..` segments are collapsed, entries that climb above `~` (`~/..`) are refused, and case is folded only for Windows-form paths (see `docs/specs/AH-0261-local-paths-normalizer.md`).
- Any other value stops the write with a message naming the setting (`localPathSettings`).
- The online hub container has no `config.json` (see `Dockerfile`), so it always uses the defaults.

## Functions (`src/local-paths.js`)
- `localPaths(text, { mode, ignore })`: path-shaped tokens that only mean something on one computer. `mode: 'link'` checks the text whole; `'prose'` skips code fences and inline code first (`stripCode`). URLs other than `file://` never count.
- `normalizePath(p)`: `$HOME`, `${HOME}`, `%USERPROFILE%`, `/home/<name>`, `/Users/<name>`, `/root`, `C:\Users\<name>` become `~`; `\` becomes `/`.
- `localPathSettings(config)`: validates and returns `{ mode, ignore }`.
- `checkLocalPaths(fields, settings, { mayRefuse })`: the notes for a write; throws under `refuse` when `mayRefuse`.
- `taskLocalPaths(task, events, settings)`: `{ linked, mentioned }` for one task. Linked: link values. Mentioned: title, details, the last handoff's next step, and history entries whose action is `note` or `handoff`.
- `localPathReport(tasks, events, settings)`, `localPathChecks(report)`: the doctor's "Task files" checks (Linked: `fix` when any, else `ok`; Mentioned: `info` when any, else `ok`). Each check carries `items`, the full list, for `--json`. Mentioned's text (AH-0223): grouped by task, each path once; tasks with a path only one computer has (`oneComputerOnly`: `~/.agent-hub/runs/...`, or a home folder of a user other than this one) come first and are never cut; the rest are cut after 20 tasks.
- `localPathPromptLine(task, settings)`: one prompt line naming where (never the paths), or null.

## Where it's checked (`src/store.js`)
- `addTask` (title, details; prose): may refuse. `sync.js` (GitHub import) passes `mayRefuse: false`.
- `linkTask` (the link; whole): may refuse.
- `addTaskNote` (the note; prose) and `handoff` (`next`; prose): never refuse.
- Each takes an optional `localPaths` settings object (tests); by default it reads `config.json`. The check runs before anything is written. Notes come back as `localPathWarnings` on the result, only when there are any.

## Output
- `emitTask` (`src/cli.js`) prints `localPathWarnings` as `Note:` lines before the GitHub notes. The local MCP server and the online hub's remote MCP both run the CLI's `run`, so their results carry the same lines.
- `hub doctor`: after the other checks, when the Database check says connected, reads open tasks and their history (60-second limit) and adds the "Task files" checks. A bad setting or a read error becomes one `fix` line.
- Job prompts: `taskData` (`src/delegate.js`) adds `localPathPromptLine` after the untrusted task block. A bad setting falls back to the defaults there, so the job still runs.

## Not changed
- `unreachableLinks` in `src/review-packet.js` (AH-0190) keeps its own test. The plan said it would use `localPaths`, but it answers a different question: is a linked file missing on this computer? For that, every absolute path counts (its test uses `/gone.md`), and `localPaths` would narrow it to the one-computer prefixes. The two don't conflict: `unreachableLinks` lists the file in the review packet's `links.txt`; `localPaths` warns when it's written.

## Tests
- `test/unit.test.js`: detector matches and non-matches, prose vs link, ignore list and home forms, settings validation and refused entries, warn/refuse/off, linked vs mentioned, doctor text (0, 1, 25 items), prompt line.
- `test/firestore.test.js`: store methods under warn, refuse and off; import never refuses; notes and handoffs written under refuse; doctor report from a real task and history; MCP `hub_task_new`, `hub_task_link`, `hub_ask`, `hub_task_note` show the note, and `refuse` and a bad value in `config.json` act through MCP.
