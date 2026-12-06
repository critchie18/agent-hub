# AH-0219 One job per AI must count live processes, not only task leases

## Problem

Casey's rule: never more than one job per AI at a time on a computer.

Dispatch counts running jobs from task run leases (`run` on the task; `running` in `dispatch()` in `src/dispatch.js`). A lease ends as soon as the job's own hub command moves the task on (`hub task phase`, `hub done`, `hub handoff`: `END_RUN` in `src/store.js`). The AI process does not have to stop then.

Live evidence (AH-0219, 2026-12-06, pvm-ai, loop on from 3:54 to 4:03 PM CT): the Codex job on AH-0183 (pid 740995) moved its task to review at about 3:57 PM, then kept polling CI with `gh run view` for 8+ minutes. Its lease had ended, so dispatch started Codex on AH-0193 (3:56), AH-0177 (3:59) and AH-0180 (4:01) while it ran. `ps` showed 3 to 4 `codex exec` processes at once.

## What the code does today (read on main at d8b04ee)

- `startJob` (`src/delegate.js`) spawns every job with `detached: true` and `child.unref()`, output to a log file and stdin ignored. On Linux and macOS that makes the job a new session and process group leader (its pgid and sid equal its pid). The process that started it (often another job's `hub mcp`) can exit without waiting for it.
- So the chain Grok saw in `ps` (a job's parent is the previous job's `hub mcp`) is a parent link only. It should not keep the old session alive. **Grok, please confirm on pvm-ai** with `ps -o pid,ppid,pgid,sid,etime,args` during the next run: each `codex exec` should have pgid = sid = its own pid. If not, detaching is broken and this plan grows a step.
- The real gap is the count: nothing remembers a job's process once its lease ends.

## Approach

1. **A job register on each computer.** When `startJob` has a pid, hub writes `<hubDir>/runs/jobs/<pid>.json`, mode 0600, created exclusively. It holds `{ agent, task, project, kind, pid, startedAt, log, procStart }`.
   - `procStart`: on Linux, the process start time from `/proc/<pid>/stat` (field 22), read once when the job starts. It tells a reused pid from the job's own. Elsewhere `null`.
   - New module `src/jobs.js`: `recordJob`, `liveJobs({ now, settings })`, `procStartOf(pid)`.
2. **Is a registered job still running?** `liveJobs` reads the folder and, for each entry:
   - POSIX: its process group is alive (`process.kill(-pid, 0)`), so a lingering child process of the job counts too. On Linux, if the leader is still there its start time must match `procStart` (a different start time means the pid was reused: the entry is dead).
   - Windows: `pidAlive(pid)`.
   - Without a start-time check (macOS, Windows), an entry older than `jobs.maxAgeHours` (below) is treated as ended, so a reused pid can't block an AI forever.
   - Dead entries are deleted by the same call (a missing file is fine: another hub process may have deleted it first).
3. **Dispatch counts both.** In `dispatch()`, `running` = live leases on this computer ∪ live register entries, one entry per job (a job with both a live lease and a live process counts once, matched by pid). `nextJob` is unchanged: `busy` is built from `running`, so an AI with any live process gets no new job, and `maxJobs` counts lingering processes too.
   - A job's lease ending still frees its *task* (the next phase can be planned), but not its *AI* until the process exits.
4. **Settings (decision n-5gd6r), `~/.agent-hub/config.json`:**
   - `jobs.countProcesses`: `true` (default). `false` goes back to counting leases only (for a computer where process checks misbehave). README says this breaks the one-job-per-AI rule.
   - `jobs.maxAgeHours`: default `6` (the stale time leases use). Used only where a pid's start time can't be checked.
   - Bad values stop dispatch with a message naming the setting.
5. **Visible.** `hub status` lists each live job with its AI, task, how long it has run, and whether its task has moved on (`lingering: task moved to review 6 min ago`). `hub doctor` adds one line per AI with more than one live job (this should never happen once this ships; if it does, it's a bug to report).
6. **Not in this task:** stopping a lingering job. Hub never kills a job's process here; a person or a later task decides (AH-0177 may cover it). Per-AI caps above one (AH-0164) will count the same `running` list.

## Tests

- Unit (`test/unit.test.js`), with a fake register folder, fake `alive` and fake `procStart`:
  - **Released but still running (the AH-0183 case):** task's lease ended (`run` null, phase moved to review), register entry alive for `codex` → `nextJob` gives Codex nothing, and gives another runner the work if one can do it.
  - Entry dead → Codex gets work; the file is deleted.
  - Pid reused on Linux (start time differs) → dead.
  - No start time and older than `maxAgeHours` → dead; younger → alive.
  - A job counted once when both its lease and its register entry are live.
  - `maxJobs` reached by lingering processes alone → nothing starts.
  - `jobs.countProcesses: false` → leases only.
  - Settings validation.
  - `startJob` writes the entry with mode 0600 and spawns with `detached: true` (already true; the test pins it).
- Emulator (`test/firestore.test.js`): one `dispatch()` run where a Codex task moves to review through `hub task phase` while its fake process stays alive; a second dispatch starts no Codex job; after the fake process ends, it does.

## Acceptance (live, Grok, on pvm-ai, loop on)

- A Codex job that moves its task on and keeps running blocks the next Codex job until it exits; `hub status` shows it as lingering.
- `ps` never shows two hub-started sessions of one AI at once.
- The `ps -o pid,ppid,pgid,sid` check above.
