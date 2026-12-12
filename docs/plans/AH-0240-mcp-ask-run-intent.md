# AH-0240 · hub_ask over MCP: confirm that starting a job is intended, and document it

## Goal
PR #285 changed `hub_ask` (src/mcp.js:201) from forcing `--no-run` when the AI gave no folder to passing `--no-run` only when `run` is false. Confirm that is intended, document it, and pin the unregistered-project case with a test.

## Findings (what was checked)
- `docs/specs/AH-0164-per-ai-parallel-cap.md`, "Queued asks": "When `ctx.dispatch` is enabled and `--no-run` is absent (MCP `run` is not false), run the immediate dispatch attempt". The tool schema says `run`: "Start it now if possible (default true)". So the new behaviour is the specified one, and the old forced no-run was the deviation.
- Safety is unchanged. `src/dispatch.js:64` refuses a task whose project has no registered folder on this computer ("doesn't know the folder of project ..."). `hub ask` then returns `launch.status: queued` with that reason and starts nothing. For a registered project every dispatch guard still applies: caps, usage, the cross-vendor review, run-as and unattended switches, and the GitHub mode of the calling MCP run.
- `rememberFolder` (src/cli.js:637, called at src/cli.js:1825 with the MCP `cwd`, which is `args.folder || ctx.cwd` at src/mcp.js:307) returns early when a project is named (`--project` or HUB_PROJECT), when `gitTop(cwd)` is null (non-git folder, or HUB_BROKERED=1), or in a temp folder. So an MCP ask with no folder AND no project registers the git repo of `ctx.cwd` (if not temp or brokered) and can start a job there. Passing an explicit project without a folder, or running from a non-git, temp or brokered cwd, skips registration.
- Vendor terms (`docs/compliance/vendor-terms-log.md`): no change. The job starts the vendor's own native CLI under the user's sign-in, exactly as CLI `hub ask` already does. No new way of running, signing in or billing.
- The task text says the unregistered case "stays task-only". In fact it reports `queued` with the unknown-folder reason. `task-only` is only for `--no-run` or a target with no runnable CLI. The docs and test should say `queued`.

## Scope
1. src/mcp.js:193: the `hub_ask` tool description says it starts right away only "if you pass folder". Reword it: it starts on this computer unless `run: false`, for a project whose folder is registered here, with every guard applied.
2. README ("Sending a job to another AI") and `docs/specs/AH-0164-per-ai-parallel-cap.md`: state that an MCP `hub_ask` starts the job like the CLI unless `run: false`, only for a project with a folder registered on this computer, with every guard applied. An AI that wants task-only passes `run: false`.
3. Test (test/firestore.test.js, beside the existing hub_ask tests): an MCP `hub_ask` for an explicit, unregistered project name (or a non-git/temp cwd, so `rememberFolder` registers nothing) and no folder returns `launch.status === 'queued'`, the reason names the unknown folder, and `spawnFn` is never called. Counterpart: `run: false` returns `task-only`.

Left out: any change to dispatch or MCP behaviour (only the tool description text changes), and any new setting.

## Risks
- A calling AI can now start a local job. This is the specified behaviour and the guards bound it. If the person wants it stricter, that is a business choice and could become a setting later.

## Decision
**Go.** Documentation, one tool-description wording fix and one test, no behaviour change, within vendor terms.
