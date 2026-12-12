# AH-0240 · When can an MCP ask start a job?

[Plan](../plans/AH-0240-mcp-ask-run-intent.md) · [Existing dispatch contract](AH-0164-per-ai-parallel-cap.md)

Omitting `folder` intentionally leaves immediate dispatch enabled by default, as in CLI `hub ask`. The caller can request task creation alone with `run: false`. A successful ask returns the task ID and a launch result even when nothing starts.

## Required regression test

Add one test beside the MCP ask cases in `test/firestore.test.js`. Use the Firestore emulator, an isolated queue, enabled dispatch, an eligible runnable target with spare capacity and a counting fake `spawnFn`. Forward dispatch reasons as in the existing parallel-cap test. Use an explicit fresh project named `unmapped` with no local folder mapping. Omit the `folder` key in both calls. Use distinct jobs to avoid deduplication.

1. Call `hub_ask` through `callTool` with `run` omitted. Assert success, a persisted task for `unmapped`, `structuredContent.launch.status === 'queued'`, and the requested target in `launch.agent`. Assert this exact `launch.reason` including the project name.

   > this computer doesn't know the folder of project "unmapped" (run any hub command in it once)

2. Repeat with `run: false`. Assert success, a second persisted task, `launch.status === 'task-only'` and reason `immediate dispatch was not requested`. Verify the dispatch call count did not increase.

After each call assert zero spawns. The first assertion on the reason rules out a false pass caused by disabled dispatch or a busy runner. Neither outcome is an MCP error.

## Documentation and verification

Update the README section “Sending a job to another AI”, AH-0164 “Queued asks” and the `hub_ask` description in `src/mcp.js`. Read each independently and verify it explains the default attempt even without a folder, the local registration requirement, applicable guards and the explicit opt-out. Remove any promise that supplying a folder guarantees a start. Include the session fallback and the two regression outcomes in the longer docs.

| Existing behavior to preserve | Check |
| --- | --- |
| Omitted or true `run` requests dispatch for a runnable target. False maps to CLI `--no-run`. | Inspect the MCP argument builder for all three values with and without a folder. Check that only strict false adds the flag. |
| The working directory defaults to `ctx.cwd`. With no project override, an eligible Git checkout can register its root before dispatch. | Trace `callTool`, `rememberFolder` and the ask handler. Verify registration precedes dispatch and explicit project, `HUB_PROJECT`, non-Git, temporary and brokered cases skip registration. Existing mappings remain usable. |
| A registered project can start in its mapped folder when eligible. Caps, usage, cross-vendor review, run-as, unattended switches and caller GitHub mode still apply. | Run the existing MCP parallel-cap test for `started` and capacity queuing. Trace both folder paths into the same guarded dispatcher and verify no fallback launch in the session directory for an unmapped project. |
| With default run, a target without a runnable CLI yields `task-only` with reason `the target has no runnable CLI`. Disabled dispatch for an otherwise eligible runnable target yields `queued` with reason `automatic dispatch is disabled here`. | Inspect the CLI ask branches with no other blocking reason and confirm neither path spawns the requested job. |

Check the implementation diff against the plan. Only documentation, the tool description string and the regression test change. No new setting, runtime logic or vendor invocation change is needed.
