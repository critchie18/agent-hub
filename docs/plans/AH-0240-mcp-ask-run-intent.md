# AH-0240 · hub_ask over MCP: confirm that starting a job is intended, and document it

## Goal
PR #285 changed `hub_ask` (src/mcp.js:201) from forcing `--no-run` when the AI gave no folder to passing `--no-run` only when `run` is false. Confirm that is intended, document it, and pin the unregistered-project case with a test.

## Findings (what was checked)
- `docs/specs/AH-0164-per-ai-parallel-cap.md`, "Queued asks": "When `ctx.dispatch` is enabled and `--no-run` is absent (MCP `run` is not false), run the immediate dispatch attempt". The tool schema says `run`: "Start it now if possible (default true)". So the new behaviour is the specified one, and the old forced no-run was the deviation.
- Safety is unchanged. `src/dispatch.js:64` refuses a task whose project has no registered folder on this computer ("doesn't know the folder of project ..."). `hub ask` then returns `launch.status: queued` with that reason and starts nothing. For a registered project every dispatch guard still applies: caps, usage, the cross-vendor review, run-as and unattended switches, and the GitHub mode of the calling MCP run.
- `rememberFolder` (src/cli.js:636) only registers a git folder that is not in a temp folder, and not when a project is named explicitly. An MCP ask with no folder or project therefore registers nothing new.
- Vendor terms (`docs/compliance/vendor-terms-log.md`): no change. The job starts the vendor's own native CLI under the user's sign-in, exactly as CLI `hub ask` already does. No new way of running, signing in or billing.
- The task text says the unregistered case "stays task-only". In fact it reports `queued` with the unknown-folder reason. `task-only` is only for `--no-run` or a target with no runnable CLI. The docs and test should say `queued`.

## Scope
1. README ("Sending a job to another AI") and `docs/specs/AH-0164-per-ai-parallel-cap.md`: state that an MCP `hub_ask` starts the job like the CLI unless `run: false`, only for a project with a folder registered on this computer, with every guard applied. An AI that wants task-only passes `run: false`.
2. Test (test/firestore.test.js, beside the existing hub_ask tests): an MCP `hub_ask` for a project with no registered folder returns `launch.status === 'queued'`, the reason names the unknown folder, and `spawnFn` is never called. Counterpart: `run: false` returns `task-only`.

Left out: any change to dispatch or MCP behaviour, and any new setting.

## Risks
- A calling AI can now start a local job. This is the specified behaviour and the guards bound it. If the person wants it stricter, that is a business choice and could become a setting later.

## Decision
**Go.** Documentation and one test, no code change, within vendor terms.
