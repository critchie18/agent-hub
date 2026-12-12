# AH-0219 One job per AI must count live processes, not only task leases

## Current plan and repository status

- **Goal.** Keep an AI's local dispatch slot occupied when its task moves on and its job process is still running. Launch jobs in detached sessions so a runner or its Hub MCP process can exit independently.
- **Changes.** The fix introduced the live-job register, process discovery, and status and doctor output. AH-0164 added versioned reservations and detached supervision. Dispatch counts each live job once against the computer limit and `agents.<ai>.maxParallel`, which defaults to one. [Original fix](https://github.com/critchie18/agent-hub/pull/267), [AH-0164 integration](https://github.com/critchie18/agent-hub/pull/285), [spec](../specs/AH-0219-live-job-cap.md).
- **Scope.** This covers dispatch on one computer. AH-0177 covers shared limits across computers, AH-0224 covers process cleanup, and AH-0196 covers job time limits.
- **Verification.** The Firestore emulator regression advances a Codex task while its fake runner stays alive, checks that a second Codex job waits, then checks that dispatch starts it after exit. AH-0164 also exercises exit-driven dispatch with a supervised stand-in runner. Both checks passed, as did the GitHub Actions OS and Node matrices for #267 and #285, but CI missed AH-0244.
- **Rollout.** On December 6, 2026 at 7:52 PM CT, #285 (`191ff4a`) was deployed to `pvm-ai` with the live job cap from #267 and the AH-0164 integration.
- **Live regression (AH-0244).** Immediately after rollout, while a Codex job was running, the `Jobs` check in `hub doctor` failed with `couldn't check live jobs: os is not defined`. For a live local lease with `procStart` and `computer` set, calling `Hub.liveRun` without options reached `os.hostname()` in `src/store.js` without an import for `os`. The project loop was turned off at 7:55 PM CT until the fix shipped.
- **Fix.** [#299](https://github.com/critchie18/agent-hub/pull/299) (`9013cde`) added `import os from 'node:os'` to `src/store.js` in `2b18902` and added direct `liveRun` coverage.
- **Live acceptance.** As of December 12, 2026, all four checks below remain pending. Hub records contain no dated pass on `pvm-ai`. Separate-account acceptance (`jobs.runAs = hub-ai`) is on hold pending AH-0312 because the Linux scan under the operator's UID excludes `sudo` processes owned by root and runners owned by `hub-ai` (finding `n-bppnu`).

## Original plan and review findings

### Problem

Casey's rule: never more than one job per AI at a time on a computer.

Dispatch counts running jobs from task run leases (`run` on the task; `running` in `dispatch()` in `src/dispatch.js`). A lease ends as soon as the job's own hub command moves the task on (`hub task phase`, `hub done`, `hub handoff`: `END_RUN` in `src/store.js`). The AI process does not have to stop then.

Live evidence (AH-0219, 2026-12-06, pvm-ai, loop on from 3:54 to 4:03 PM CT): the Codex job on AH-0183 (pid 740995) moved its task to review at about 3:57 PM, then kept polling CI with `gh run view` for 8+ minutes. Its lease had ended, so dispatch started Codex on AH-0193 (3:56), AH-0177 (3:59) and AH-0180 (4:01) while it ran. `ps` showed 3 to 4 `codex exec` processes at once.

### Launch behavior before the fix (main at d8b04ee)

- `startJob` (`src/delegate.js`) spawns every job with `detached: true` and `child.unref()`, output to a log file and stdin ignored. On Linux and macOS that makes the job a new session and process group leader (its pgid and sid equal its pid). The process that started it (often another job's `hub mcp`) can exit without waiting for it.
- So the chain Grok saw in `ps` (a job's parent is the previous job's `hub mcp`) is a parent link only. It should not keep the old session alive. **Grok, please confirm on pvm-ai** with `ps -o pid,ppid,pgid,sid,etime,args` during the next run: each `codex exec` should have pgid = sid = its own pid. If not, detaching is broken and this plan grows a step.
- The real gap is the count: nothing remembers a job's process once its lease ends.

### Approach

Review changes from Grok's plan review of 43c5e90 are marked (R1) to (R4).

**Live finding behind R1 (Grok, pvm-ai, 2026-12-06 4:40 PM CT):** `codex-linux-sandbox` processes 260390 and 277635 had ppid 1 and pgid = sid = their own pid, and had run 17 hours with Firestore emulators from AH-0178/AH-0014 inside them. Codex's sandbox starts its own session, so a job's leftover children escape the job's process group. A register plus a process-group check alone would miss them.

1. **A job register on each computer.** When `startJob` has a pid, hub writes `<hubDir>/runs/jobs/<agent>-<pid>.json`, mode 0600, created exclusively. It holds `{ agent, task, project, kind, pid, startedAt, log, procStart }`.
   - `procStart` is the process start time as the operating system reports it, read once when the job starts (R2):
     - Linux: `/proc/<pid>/stat` field 22.
     - macOS: `ps -o lstart= -p <pid>`.
     - Windows: the process `CreationDate` (`Get-CimInstance Win32_Process`).
   - It tells a reused pid from the job's own.
   - New module `src/jobs.js`: `recordJob`, `liveJobs`, `listProcesses`, `procStartOf`.
2. **Is a registered job still running?** For each register entry:
   - Its process group is alive (POSIX `process.kill(-pid, 0)`) or its pid is alive (Windows), and the leader's start time still matches `procStart` when the leader is there.
   - A different start time means the pid was reused: the entry is dead and is deleted.
   - **Fail closed (R2):** if the start time can't be read (at start or now), or the check gives an error other than "no such process" (`ESRCH`), the entry counts as running and `hub doctor` says why. `EPERM` counts as running. A register file that can't be parsed counts its AI as busy (the AI is in the file name: `<agent>-<pid>.json`). There is no age limit: an entry ends only when its process is gone.
3. **Backstop: unregistered processes (R1).** Each dispatch also lists this user's processes (`listProcesses`) and counts any that match a runner's headless job command as a running job of that AI:

   | AI | Matches (the command hub launches) |
   |---|---|
   | claude | `claude` with `-p` |
   | codex | `codex exec`, and any `codex-linux-sandbox` |
   | antigravity | `agy` with `-p` |
   | grok | `grok` with `--prompt-file` |
   | muse | `muse exec` |

   - A match is on the program name (the base name of the first word, or of the script for `node <script>`) plus the marker. Never on other text in the command line (prompts and paths can contain anything).
   - Excluded: `codex app-server` (the usage reader daemon; Grok saw one running 22 h).
   - Interactive sessions (no `-p` / `exec` / `--prompt-file`) don't match, so a person using an AI by hand doesn't block hub. A person's own headless run (`claude -p` in a terminal) does count, which keeps the one-job rule account-wide.
   - This catches jobs started before this update ships (no register entry), and leftovers that escaped the job's process group, like the codex sandboxes above. A leftover blocks that AI until it ends; `hub doctor` and `hub status` list it with its pid, start time and command, so a person can stop it. Hub never stops it.
   - How: Linux reads `/proc` (no child process); macOS runs `ps -axo pid=,ppid=,pgid=,uid=,lstart=,command=`; Windows runs `Get-CimInstance Win32_Process` once through PowerShell. Only processes of the user hub runs as.
   - **Fail closed (R2):** if the process list can't be read, every AI counts as busy for that dispatch (nothing starts) and `hub doctor` says why.
   - The match table is shipped code next to each runner's launch arguments (`RUNNERS[*].jobMatch` in `src/delegate.js`), so a change to how hub launches an AI changes its match in the same place. A test checks that each runner's own launch arguments match its `jobMatch`.
4. **Dispatch counts all three.** `running` = live leases on this computer ∪ live register entries ∪ unregistered matching processes, one per process tree (a lease and a register entry with the same pid count once; a matching process whose pid, or whose process group or session leader, is a registered job counts with that job). `nextJob` is unchanged: `busy` comes from `running`, so an AI with any live job process gets no new job, and `maxJobs` counts them too.
   - A job's lease ending still frees its *task* (the next phase can be planned), but not its *AI* until its processes are gone.
5. **Settings (decision n-5gd6r), `~/.agent-hub/config.json`:**
   - `jobs.countProcesses`: `true` (default). Count register entries.
   - `jobs.countUnregistered`: `true` (default). Count the backstop scan (R1).
   - `false` for either is for a computer where the check misbehaves; the README says it breaks the one-job-per-AI rule, and `hub doctor` shows a `fix` line while either is off.
   - Bad values stop dispatch with a message naming the setting.
   - (`jobs.maxAgeHours` from the first plan is dropped: no age limit, R2.)
   - **Person-only (R3).** Today no hub command writes settings. What stops a job writing `~/.agent-hub/config.json` itself is each runner's own profile: Codex's sandboxes allow writes only in the workspace (and temp), Antigravity's build profile allows writes only in the project folder and temp and denies `.agent-hub` paths in commands, and review jobs can't write. Claude, Grok and Muse build jobs are not verified (their unattended jobs are off; AH-0193 covers their profiles). When AH-0193/AH-0194 adds hub's settings commands and its person-only list, `jobs.countProcesses` and `jobs.countUnregistered` go on that list. The README says both are person-only.
6. **One computer (R4).** The register and the scan see only this computer. With the loop on two computers (the Grok Bot box and pvm-ai), each could run one Codex job at once. AH-0177 (#258) shares the live count through the hub store across computers. Until it ships, the README says to run the loop on one computer only, and `hub status` shows a warning when the hub store shows a live lease from another computer for the same AI.
7. **Visible.** `hub status` lists each live job: AI, task (or "unregistered"), pid, how long it has run, and whether its task has moved on (`lingering: task moved to review 6 min ago`). `hub doctor` adds a "Jobs" group: one line per AI that has more than one live job process tree, each unregistered match, and each fail-closed reason.
8. **Not in this task:** stopping a lingering job. Hub never kills a job's process here; a person or a later task decides (AH-0177 may cover it). Per-AI caps above one (AH-0164, one key per AH-0222) will count the same `running` list.

### Tests

- Unit (`test/unit.test.js`), with a fake register folder, fake process list and fake start times:
  - **Released but still running (the AH-0183 case):** the task's lease ended (`run` null, phase moved to review) while its register entry is alive for `codex` → `nextJob` gives Codex nothing, and gives another runner the work if one can do it.
  - **Escaped sandbox (the 4:40 PM case):** no register entry, a `codex-linux-sandbox` process with its own session → Codex is busy; doctor lists it.
  - **Running before the update:** a `codex exec` process with no register entry → Codex is busy.
  - `codex app-server` alone → Codex is free. Interactive `claude` (no `-p`) → Claude is free. A prompt or path containing `codex exec` in another program's command line → no match.
  - Each runner's launch arguments from `RUNNERS[*].args` match its own `jobMatch`.
  - Entry dead (`ESRCH`) → Codex gets work; the file is deleted.
  - Pid reused (start time differs) → dead.
  - Fail closed: start time unreadable, `EPERM`, unparsable register file, process list unreadable → busy, with the doctor line.
  - A job counted once when its lease, its register entry and its matching processes are all live.
  - `maxJobs` reached by lingering processes alone → nothing starts.
  - Settings: defaults, `false` for each (and the doctor `fix` line), bad values.
  - `startJob` writes the entry with mode 0600 and spawns with `detached: true` (already true; the test pins it).
- Emulator (`test/firestore.test.js`): one `dispatch()` run where a Codex task moves to review through `hub task phase` while its fake process stays alive; a second dispatch starts no Codex job; after the fake process ends, it does.

### Acceptance (live, Grok, on pvm-ai, loop on)

- A Codex job that moves its task on and keeps running blocks the next Codex job until it exits; `hub status` shows it as lingering.
- `ps` never shows two hub-started sessions of one AI at once.
- With a leftover `codex-linux-sandbox` running, no Codex job starts and `hub doctor` lists it.
- The `ps -o pid,ppid,pgid,sid` check above.
