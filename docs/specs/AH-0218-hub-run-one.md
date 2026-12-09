# AH-0218 spec: `hub run <id>`

Plan: `docs/plans/AH-0218-hub-run-one.md` (Grok READY at a4bc824).

## Setting (`~/.agent-hub/config.json`)
- `run.agentsMayStartOne` (default `false`): whether an AI may use `hub run <id>`.
  - An AI is anyone with `HUB_AGENT` or `--agent` set, or calling through MCP.
  - Any value but `true`/`false` is an error naming the setting.
  - Checked in `runSettings` in `src/dispatch.js`.

## Dispatch (`src/dispatch.js`)
- New option `only` (a task id):
  - `allowTask` becomes that id, so the loop switch is lifted for it alone.
  - `candidates` hold only that task.
  - At most one job starts.
- Everything else is unchanged and still applies:
  - the AH-0219 live-job count (leases, register, scan) and `maxJobs`;
  - one writer per folder;
  - approvals and the deploy OK;
  - stop limits and the review breakers;
  - review rules: a reviewer from a different company (`differentVendor`) and the reviewer order;
  - usage caps (`usageBlock` and routing);
  - the review packet and its retry wait;
  - runner guards and sign-in checks;
  - `hub pause`, `HUB_NO_DISPATCH`, and CI or cloud detection.
- `explainQueue` takes `allowTask`, so the reason given for the named task never names the loop switch.

## CLI (`src/cli.js`) and MCP (`src/mcp.js`)
- `hub run <id>`:
  - It is refused for an AI unless `run.agentsMayStartOne` is `true`. The message tells it to ask the person.
  - An unknown id and a closed task (done or cancelled) are errors.
  - Started: `Started <ai> on <id> (<kind>) — <reason>; log: <log>`.
  - Not started: `<id> didn't start: <why>` (from `explainQueue`), or the dispatch notes (paused, switched off).
  - `--json`: `{ started, notes, task: { id, why } }`.
- `hub run` with no id is unchanged.
- MCP `hub_run` takes an optional `id`, which goes through the same check. MCP is never a person.
- Docs: `hub help` (command list and settings line), and README under the hub loop.

## Tests
- Unit, `dispatch only`:
  - With the loop off, it starts just the named task, where a plain dispatch starts nothing.
  - With the loop on, it starts only the named task, though two slots are free.
  - A lingering job of its AI blocks it.
  - Paused and `HUB_NO_DISPATCH` stop it.
- Unit, `hub run <id>`:
  - A person starts it.
  - `--agent`, `HUB_AGENT` and MCP are refused by default and allowed with the setting on.
  - A bad setting is refused.
  - Closed and unknown ids are refused.
  - `--json` shape.
- Emulator, the acceptance case:
  1. The loop is off, and a review task (authored by Claude) has two other ready tasks beside it.
  2. `hub task link <id> pr <url>`, then `hub run <id>`.
  3. Exactly one job starts: a Codex review with the PR copy (repo, number, pinned commit) on the task's run.
- `test/helpers/fake-github.js`: the fake GitHub from the AH-0190 packet tests, now shared by both test files.
