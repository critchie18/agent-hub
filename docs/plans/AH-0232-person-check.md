# AH-0232 Person-only commands: tell a hub job by its processes, not only by HUB_AGENT

## Problem

Three commands are for a person only:
- `hub run <id>` (AH-0218);
- `hub task approve`;
- `hub review-reset`.

Each refuses when `HUB_AGENT` or `--agent` is set, or the call comes through MCP. A hub job's AI can unset `HUB_AGENT` (for example `env -u HUB_AGENT hub run AH-1`) and be treated as a person. Found in Grok's review of #275.

## What the code does today (read on main at 67866b7)

- `startJob` (`src/delegate.js`) gives each job `HUB_AGENT=<ai>` and spawns it detached, with stdin ignored. The job is its own session and process group on Linux and macOS.
- Each command's check:

  | Command | Refused when | Also needs a terminal |
  |---|---|---|
  | `hub task approve` | MCP, `--agent`, `HUB_AGENT` | yes: stdin and stderr must be a TTY, then a typed `yes` |
  | `hub review-reset` | MCP, `--agent`, `HUB_AGENT` | yes: stdin must be a TTY |
  | `hub run <id>` | MCP, `--agent`, `HUB_AGENT` (unless `run.agentsMayStartOne`) | no, on purpose: the operator shell on pvm-ai has no TTY |

- A job has no TTY, so approve and review-reset already need the AI to fake one. `hub run <id>` is the open gap.
- AH-0219's `src/jobs.js` can list this user's processes (`listProcesses`), match each runner's headless job command (`jobMatchers`), and read the job register.

## Approach

1. **New check in `src/jobs.js`:**
   - `insideHubJob({ pid = process.pid, list, matchers, dir })` returns `{ job: { agent, pid } | null, problem: string | null }`.
   - It walks up from the hub process through its parents in this user's process list. The first ancestor that is a registered job (the register's pids) or matches a runner's headless job command (`jobMatch`) is the job.
   - It also checks the hub process's own session and process group: if either is a registered or matching job's pid, that counts too. This catches a child left in the job's session after its parent ended.
   - Ancestors owned by another user (root's `runuser`, the gateway) aren't in the list, so the walk stops there. The pvm-ai operator shell stays a person.
2. **One shared check: `requirePerson(what, ctx, values)` in `src/cli.js`:**
   - The current refusals stay as they are.
   - Then, when the setting is on, it adds `insideHubJob`. A match is refused: `"<what> is for a person; this runs inside <ai>'s hub job (process <pid>)."`
   - If the process list can't be read, it fails closed. The refusal names the setting to switch off if that's wrong on this computer.
   - Used by `hub run <id>`, `hub task approve` and `hub review-reset`.
   - `run.agentsMayStartOne: true` still lets AIs use `hub run <id>`, so the check is skipped then.
   - The TTY needs of approve and review-reset stay. No TTY need is added to `hub run <id>`.
3. **Setting:** `person.checkProcesses`, default `true`.
   - Any value but `true`/`false` is an error naming the setting.
   - `hub doctor` gives a `fix` line when it's `false`.
   - Documented in README and `hub help`.
4. **Runner permissions:** Antigravity's build profile no longer allows `env` (since #269). The other runners' profiles are AH-0193's. This plan adds no new profile rules.

## Limits (to state in the README)

- A job that deliberately leaves both its process tree and its session (for example a double fork plus `setsid`) isn't caught. Only operating-system isolation would catch it. Such a job would still pass every dispatch guard.
- The check covers this computer's processes only.
- `HUB_RUN_ID` (AH-0164) isn't built yet. It can become a third signal later.

## Tests

- Unit, `insideHubJob` with sample process lists:
  - a direct child of `codex exec`;
  - a grandchild through a shell;
  - an ancestor that is a registered pid;
  - same session, but the parent ended (ppid 1);
  - no job in the chain;
  - an ancestor of another user (missing from the list), so the walk stops;
  - an interactive `claude` (not a job) as parent;
  - an unreadable list.
- CLI: `hub run <id>`, `hub task approve` and `hub review-reset` with `HUB_AGENT` unset but a fake job ancestor are refused with the new message. With no ancestor, the person path works. With `person.checkProcesses: false`, only the old checks apply. A bad setting value is refused. An unreadable list is refused, naming the setting.
- Doctor: the `fix` line when the setting is off.
