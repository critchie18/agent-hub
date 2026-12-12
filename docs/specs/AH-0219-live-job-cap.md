# AH-0219 spec: one job per AI counts live processes

Based on the [reviewed plan](../plans/AH-0219-live-job-cap.md). On one computer, moving a task releases its lease. A live job still occupies one slot until its processes exit, regardless of elapsed time.

[AH-0164](AH-0164-per-ai-parallel-cap.md) adds versioned reservations and makes the per-AI cap configurable. The legacy register and discovery described below remain available during upgrades.

## Settings (`~/.agent-hub/config.json`)
- `jobs.countProcesses` (default `true`): count the legacy PID-keyed register. Versioned reservations always count.
- `jobs.countUnregistered` (default `true`): count the process scan.
- Missing or null values use the defaults. Other non-booleans stop dispatch. Only a person should disable either check. Doing so can allow overlapping jobs.

## Data
- The register: `<hubDir>/runs/jobs/<agent>-<pid>.json`, folder 0700, file 0600, created with `wx`. Fields: `agent, task, project, kind, pid, startedAt, log, procStart`.
- `procStart`: Linux `/proc/<pid>/stat` field 22; macOS `ps -o lstart=`; Windows `CreationDate` (UTC, ISO). `null` if it can't be read.

## Functions (`src/jobs.js`)
- `listProcesses()`: this user's processes `{ pid, ppid, pgid, sid, start, argv }`, finished (zombie) processes left out. Linux reads `/proc`; macOS `ps -axo pid=,ppid=,pgid=,uid=,stat=,lstart=,command=`; Windows `Get-CimInstance Win32_Process` through PowerShell. Throws if the list can't be read.
- `programName(argv)`: base name of the first word (or of the script after `node`/`bun` and its options), without `.exe/.cmd/.bat/.js/.mjs/.cjs`; a script named `cli`, `index` or `main` takes its package folder's name.
- `jobMatchers` (used as `RUNNERS[*].jobMatch` in `src/delegate.js`): claude `-p`/`--print`; codex `exec` as first command word (skipping codex's valued options) or any `codex-linux-sandbox`; agy `-p`; grok `--prompt-file`; muse `exec` first. `codex app-server` and interactive sessions don't match.
- `recordJob(entry)`: writes the register file.
- `processState(target)`: `kill(target, 0)`: `alive` (also `EPERM`), `dead` (`ESRCH`), else `unknown`.
- `liveJobs({ settings })`: `{ jobs, problems, allBusy }`.
  - Register entry: with a process list, the list decides whether the leader, or any other process in its process group or session, is alive; without one (`countUnregistered` false), `processState(pid)` and `processState(-pid)` (POSIX). Both dead: entry deleted. Leader alive with a different start time: pid reused, entry deleted. Start time unreadable, or state `unknown`: counts, with `why`.
  - Unparsable register file: its AI (from the file name) counts as busy; a file name without an AI makes every AI busy (`allBusy`).
  - Process scan: each matching process that isn't a registered job, or under one (its process group or session leader, or an ancestor, is a registered job or an earlier match of the same AI), is an unregistered job.
  - Process list unreadable: `allBusy`.
- `jobStatusLines(scan, tasks, { computer, isLive })`, `jobDoctorChecks(scan, settings)`.
- `REAL_JOBS` (`scan`, `record`) and `NO_JOBS`.

## Dispatch (`src/dispatch.js`)
- `jobSnapshot` merges reservations, legacy entries, live leases and process discovery into one count. Each dispatch round uses the snapshot under the per-computer lock.
- The scheduler applies `maxJobs`, `agents.<ai>.maxParallel` and the writer limit to that snapshot. An unregistered process with no known project or folder holds the AI and computer slots.
- The test injection seam can supply a process scan and liveness predicate. Production spawn uses the supervisor and a versioned reservation.

## Output
- An unregistered job's run time comes from its process start (AH-0226): on Linux, `/proc/stat` btime plus the start tick over `getconf CLK_TCK` (`linuxClock`, read once per scan; 100 when `getconf` can't be read); unknown when the boot time can't be read. `hub doctor` includes that start time. The raw start tick stays what pid reuse is checked against.
- `hub status`: "Jobs on this computer" with current occupancy and the configured limits: each live job (AI, task or "no task", pid, run time, lingering or unregistered), and a warning for each live lease of another computer (run the loop on one computer until AH-0177). JSON: `jobs`.
- `hub doctor`: "Jobs" group: settings off, an AI above its configured cap, each unregistered match (its start time, with `kill <pid>` as the fix; hub never stops it), each fail-closed reason; `ok` otherwise.

## Not in this task
- Stopping lingering jobs; cross-computer counts (AH-0177); person-only settings (AH-0225 with AH-0193/AH-0194).

## Acceptance checks

These are required outcomes. Use isolated register directories, simulated process lists and fake runners in automated tests. The live checks below require a separate rollout.

### Dispatch and launch

1. In the Firestore emulator (`test/firestore.test.js`), start a fake Codex job with a second eligible Codex task queued. Move the first to review and confirm its run lease clears. Keep its process alive through another dispatch. Assert zero additional Codex starts and status containing `lingering: its task moved on to review`. End the process, dispatch again and assert the stale entry disappears and exactly one new job starts.
2. Repeat in unit fixtures with a handoff, a closed task and a replacement run ID. Advance the clock by days. The old process still counts, a closed task reads `lingering: its task is closed`, and an eligible different AI can work if computer and writer limits permit.
3. Combine a local lease, reservation, legacy record, leader and matching descendants for one job. Assert one occupied slot, including when only the reservation exists before launch. With the default cap of one, concurrent dispatch rounds cannot both admit a job for that AI. With a fixture cap of two, admit one more and block a third. Fill `maxJobs` with lingering jobs alone and assert no AI starts. Verify a known writer still blocks a conflicting writer.
4. Capture spawn options for the supervisor and runner. Both launch detached. Verify the launching client disconnects and can exit while the supervised runner continues, with output going to its log. In the supervised stand-in test, verify exit triggers dispatch and releases capacity without another task transition.

### Register and discovery (`test/unit.test.js`)

| Fixture | Expected result |
| --- | --- |
| Record a legacy job twice for one PID | Read back all fields and platform start identifier above. Check POSIX permissions and that the second exclusive write fails without replacing the first. |
| Matching leader, then only a POSIX group or session member, then neither | Count one, one, zero. Prune the dead entry. With scanning disabled simulate `ESRCH` for PID and group, PID only on Windows. |
| Live PID with different start identifier | Prune the old record. Independently count a new matching headless command. |
| Probe returns `EPERM`, unknown error, or start identifier missing at either observation | Keep the slot. Treat permission denial as alive. For unknown state or missing time check doctor for `can't tell whether process <pid> is running` or `the start time of process <pid> can't be read`. |
| Corrupt record with recognizable AI, then unidentifiable record, then failed process listing | Block that AI in the first case and all AIs in the latter two. Assert doctor reports the cause and status reports `every AI counts as busy` for global failures. |
| Each runner's generated argv and the aliases, wrappers and extensions above | Match its own AI only. Include a manual headless run, pre-upgrade Codex and an escaped, reparented sandbox as independent jobs. Collapse same-tree matches by ancestry, group or session. |
| Interactive CLI, app-server, unrelated executable with marker in prompt or path, other user, zombie | No occupied slot from any of these fixtures. |
| Linux, macOS and Windows process fixtures | Compare parsed IDs, argv and start values to the platform fields above. On Linux check boot time plus ticks divided by clock rate, fallback rate 100, unknown duration without boot time and unchanged raw ticks. |

### Configuration and diagnostics

- Test omitted, null and explicit true settings with both sources populated. Disable each separately in fixtures and verify only that source disappears, reservations still count and doctor gives a `fix` naming the setting. Check README guidance on person-only changes, overlap risk and running the loop on one computer.
- Supply an array for `jobs`, then a string or number for each switch. Assert no launch and the corresponding exact message below, substituting the key and JSON-encoded value.

```text
The "jobs" setting in ~/.agent-hub/config.json must be an object, e.g. { "countProcesses": true }.
jobs.<key> in ~/.agent-hub/config.json must be true or false (default true), not <value>.
```

- Compare status text and JSON against a mixed snapshot. Check local totals, per-AI limits, task, PID or pending reservation ID, elapsed time and unregistered labels. Add a live remote lease and verify a warning naming the computer and task without changing local counts. Expire it and verify the warning disappears.
- Check doctor with a clean snapshot (`ok`), above-cap trees and an unregistered sandbox. Expect a separate finding for each exceeded cap and each unregistered process with PID, command identification, start time when available and manual stop guidance. Assert neither diagnostics nor dispatch sends a terminating signal.

### Live acceptance on pvm-ai

During an approved loop run at the default cap, correlate status and dispatch logs with repeated `ps -o pid,ppid,pgid,sid,etime,args -p <pid-list>` samples. Verify each detached session leader has PID = PGID = SID even when launched from Hub MCP. Confirm the launcher can exit independently. Observe a task move while its job lingers and verify the next same-AI session starts only after exit. With an escaped Codex sandbox present, verify doctor identifies it and Codex stays blocked. Record these observations separately from CI.
