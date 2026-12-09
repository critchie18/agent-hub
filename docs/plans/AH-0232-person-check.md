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
1a. **Sandbox check (Linux; Grok's review of 8a2dbbc, R1).** Codex's command sandbox on pvm-ai runs tool commands under `bwrap` with `--unshare-pid`, a fresh `/proc`, `--new-session` and `--unshare-user`. A hub process started there sees only the sandbox's processes. So `codex exec` is not an ancestor, the session is new, and the list reads fine: step 1's checks would all pass. So hub also checks whether it runs in the host's own namespaces:
   - **User namespace:** `/proc/self/uid_map` must be the full identity map `0 0 4294967295` (whitespace ignored). Anything else means a user namespace.
   - **PID namespace:** the `NSpid` line in `/proc/self/status` must have one value. More than one means a nested PID namespace. (Grok saw `NSpid: 888650 1` for the sandboxed process; the gateway shell has a single value.)
   - If either says sandbox, or either file can't be read on Linux, the command is refused: `"<what> is for a person; hub is running inside a sandbox (user or PID namespace), so it can't tell whether this is an AI's job."`
   - A computer where hub legitimately runs in a container uses the same switch, `person.checkProcesses: false`.
   - New `inSandbox({ proc = '/proc', platform })` in `src/jobs.js`: `{ sandbox: bool, why }`. Off Linux it returns `false`. Not verified: whether Codex's macOS sandbox (Seatbelt) hides parent processes; if it does, macOS needs its own check (to confirm on a Mac before relying on it).
2. **One shared check: `requirePerson(what, ctx, values)` in `src/cli.js`:**
   - The current refusals stay as they are.
   - Then, when the setting is on, it adds `inSandbox` and then `insideHubJob`. A match is refused: `"<what> is for a person; this runs inside <ai>'s hub job (process <pid>)."`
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
- `HUB_RUN_ID` arrives with #285 (AH-0164). Once that merges, it can become another signal.
- A job that deliberately leaves its process tree and session is OS isolation, which Grok filed as AH-0241 (Casey's decision).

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
- Unit, `inSandbox` with sample `/proc` folders:
  - the host (identity `uid_map`, one `NSpid`);
  - Codex's bwrap sandbox (`uid_map` `1000 1000 1`, `NSpid: 888650 1`);
  - only the user namespace;
  - only the PID namespace;
  - a missing `uid_map` or `status`, which fails closed;
  - off Linux, always `false`.
- CLI: `hub run <id>`, `hub task approve` and `hub review-reset` with `HUB_AGENT` unset but a fake job ancestor, or a sandbox, are refused with the new message. With no ancestor, the person path works. With `person.checkProcesses: false`, only the old checks apply. A bad setting value is refused. An unreadable list is refused, naming the setting.
- Doctor: the `fix` line when the setting is off.
