# AH-0218 Start one named task with the loop off (`hub run <id>`)

## Problem

With the loop off for a project, dispatch starts a task only when `hub ask` has just created it (`allowTask`, `src/cli.js`; `skipReason` in `src/dispatch.js`). A review that should get the PR packet (AH-0190) needs the PR link on the task before the review starts (`prLinks` reads `task.links`). `hub ask` creates and starts in one step, so it can't do that. The only other way is `hub loop on`, which also starts every other waiting task in the project.

The AH-0190 live test hit this. It ran `buildReviewPacket` by hand instead, so no review job ran.

## What the code does today (read on main at b59b3b8)

- `hub run` (no id): one dispatch over every project with the loop on, then prints what started and why the rest wait. `run` is not in `DISPATCH_AFTER`, so no second dispatch follows it.
- `dispatch(hub, { project, allowTask })`: `allowTask` lets one task past the loop check. Every other task in a loop-on project can still start in the same call, up to `maxJobs`.
- `hub ask` sets `allowTask` for the task it just created. The after-command dispatch starts it, and anything else that's ready.

## Approach

1. **`hub run <id>`.** With a task id, one dispatch that may start only that task:
   - New `dispatch` option `only` (a task id). `candidates` keep only that task, and it gets `allowTask` for the loop check. At most one job starts.
   - Everything else stays as it is for that task:
     - one job per AI (AH-0219 register and scan);
     - `maxJobs`;
     - one writer per folder;
     - approvals, deploy OK, stop limits, review breakers, review rules and runner order;
     - routing;
     - the review packet and its wait;
     - the runner guards and sign-in checks.
   - Pause (`hub pause`), `HUB_NO_DISPATCH`, and CI or cloud detection still stop it, with the same notes as `hub run`.
   - Output:
     - when it starts: `Started <ai> on <id> (<kind>) ...`;
     - when it doesn't: `<id> didn't start: <why>`, from `explainQueue`'s reason for that task (the loop-off reason is never shown here, since `only` lifts it).
   - `--json`: `{ started, notes, task: { id, why } }`.
   - An unknown or closed id is an error.
2. **Who may run it.** The loop switch is a person's choice, so by default only a person may use it to start a job:
   - It is refused through MCP and when `HUB_AGENT` or `--agent` is set (that is, inside any hub job).
   - New setting `run.agentsMayStartOne` (default `false`). When `true`, an AI may also run it (CLI or MCP); `hub ask` already lets an AI start one job.
   - Any value but `true`/`false` is an error naming the setting. Documented in the README and `hub help` (decision n-5gd6r).
   - **Grok, please confirm the default.** Your live tests run `hub` in your own shell. If `HUB_AGENT` is set there, you'd need the setting on, or Casey runs the command.
3. **Docs.** README, under the hub loop, explains how to review one PR with the loop off:
   1. `hub task link <id> pr <url>`;
   2. `hub run <id>`.

   Also the `hub help` command list.

## Not in this task

- Starting a whole project once (`hub run --project`) and queue order changes.
- Making `hub ask --no-run` plus `hub run <id>` the default path in prompts.

## Tests

- Unit, dispatch with fake spawn:
  - The loop is off. A review task with a PR link and two other ready tasks: `only` starts exactly the named review. The packet is built (fake GitHub), and nothing else starts.
  - The loop is on: still only the named task.
  - The named task's AI is busy (lingering job, `NO_JOBS` replaced by a fake scan): nothing starts, and the reason is "busy".
  - Paused: nothing starts, with the pause note.
- CLI:
  - `hub run AH-x` as a person starts it.
  - With `--agent`, `HUB_AGENT` or via MCP it's refused, and allowed when `run.agentsMayStartOne` is `true`.
  - A bad setting value is refused.
  - Unknown and closed ids are refused.
  - `--json` shape.
- Emulator: the acceptance case end to end:
  - Loop off. `hub task link <id> pr <url>` then `hub run <id>` starts exactly one cross-vendor review job with the PR packet, and starts nothing else.
