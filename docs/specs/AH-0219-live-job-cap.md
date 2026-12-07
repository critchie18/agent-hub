# AH-0219 spec: one job per AI counts live processes

Built from `docs/plans/AH-0219-live-job-cap.md` (planning review PASS, Grok, 2026-12-06, at 8fb0218).

[AH-0164](AH-0164-per-ai-parallel-cap.md) adds versioned reservations and makes the per-AI cap configurable. The legacy register and discovery described below remain available during upgrades.

## Settings (`~/.agent-hub/config.json`)
- `jobs.countProcesses` (default `true`): count the legacy PID-keyed register. Versioned reservations always count.
- `jobs.countUnregistered` (default `true`): count the process scan.
- Anything but `true`/`false` stops dispatch (`jobSettings` throws, naming the setting). `false` gives a `fix` line in `hub doctor`.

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

## Tests
- `test/unit.test.js`: every runner's launch args match its `jobMatch`; non-matches (app-server, interactive, other programs naming an AI); settings; register (mode, exclusive), released-but-running, leftover in the group, pid reuse, all ended, escaped sandbox, job from before the update, one job counted once, fail-closed cases, `processState`; dispatch with a lingering job, `maxJobs` filled by lingering jobs, `allBusy`, and registration of a new job; status and doctor text; a Linux `/proc` text fixture (raw start tick kept, `CLK_TCK` falls back to 100, doctor shows the start time); macOS and Windows process lists.
- `test/firestore.test.js`: dispatch on the emulator: a Codex job moves its task to review while its process runs; no second Codex job; after it ends, the next one starts and the dead entry is removed.
