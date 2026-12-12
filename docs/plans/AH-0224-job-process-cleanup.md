# AH-0224 · Clean up processes a job leaves behind (issue #265)

## Goal

Stop background processes that a hub job leaves running after it ends (such as orphaned Firestore emulators and lingering `codex-linux-sandbox` subtrees), record anything hub had to kill, surface leftover runner-sandbox processes with no live job in `hub doctor`, and expose the cleanup behavior as a documented hub setting.

Why we should do it: on 2026-12-06 on `pvm-ai`, two `codex-linux-sandbox` process groups (`ppid=1`, `pgid=sid=pid`, ~17 hours old) kept Firestore emulators running after AH-0178/AH-0014 work ended. Under AH-0219/AH-0164, any lingering process in a job's group or an escaped sandbox also holds that AI's dispatch slot indefinitely until someone stops it by hand.

## What we checked (origin/main `f06991f`)

- **Job launch and supervisor** (`src/delegate.js`, `src/supervisor.js`, `src/runas.js`):
  - `startJob()` spawns every job with `detached: true` (`src/delegate.js:611`), giving POSIX jobs their own session and process group (`pid = pgid = sid`).
  - `src/supervisor.js` (`retire()`, lines 95–121) snapshots `runner` and up to 32 `descendants` via `liveJobs()`, then waits indefinitely after `child` exits until all tracked members exit; it never kills leftovers.
  - On `publish()` abort (`src/supervisor.js:44`), `process.kill(-pid)` fails silently with `EPERM` when `jobs.runAs` is set because `pid` is root-owned `sudo`.
- **Separate AI account wrapper** (`scripts/hub-job`, `install.sh:1320-1347`, `docs/plans/AH-0241-separate-ai-user.md`):
  - On Linux with `jobs.runAs` (e.g. `hub-ai`), the operator (`srvadmin`, running `supervisor.js`/`dispatch.js`) cannot signal `root`-owned `sudo` or `hub-ai`-owned job processes (`EPERM`).
  - `scripts/hub-job` launches the AI CLI via `setsid` (`job=$!`), sets `HUB_RUN_ID`, waits for `$job`, and then loops forever on line 82 (`while kill -0 -- -"$job" ...`) waiting for leftover processes in `-$job` to exit on their own.
  - `/etc/sudoers.d/zz-agent-hub` already allows `NOPASSWD: /usr/local/libexec/hub-job` without restricting subcommands, so `scripts/hub-job` can clean up on exit and expose a validated `stop` mode with no sudoers change.
- **Process scan, doctor, and leases** (`src/jobs.js`, `src/dispatch.js`, `src/store.js`, `docs/specs/AH-0219-live-job-cap.md`, `docs/specs/AH-0164-per-ai-parallel-cap.md`):
  - `jobMatchers` (`src/jobs.js:236-242`) already matches all five headless runner commands plus `codex-linux-sandbox`, while excluding `codex app-server` and interactive sessions.
  - `jobDoctorChecks()` (`src/jobs.js:997-1048`) already flags unregistered matches (with fix text saying hub never stops them), paired with `jobs.countUnregistered`.
  - **Open cross-UID gap (`AH-0312`, finding `n-bppnu`):** Linux `listProcesses()` (`src/jobs.js:66,106`) currently filters `/proc` strictly to `process.getuid()`, so operator-run `hub doctor` and `supervisor.js` cannot see `hub-ai` processes until AH-0312 lands.
  - `END_RUN` (`src/store.js:340`) clears `task.run` when a job calls `done`, `phase`, `review`, `handoff`, or `release`; `dispatch()` reaps dead/expired leases via `runFailed()` / `runPaused()` (`src/dispatch.js:359-393`).
- **Settings and rules** (`src/settings.js`, `docs/settings.md`, `docs/rules.md`, `src/guard.js`):
  - Local `jobs.*` settings live in `~/.agent-hub/config.json`; `SETTINGS_SCHEMA` and `RULES_REGISTER` support `hub config get|set|unset|list|help`, interactive-person authorization for weakening protections, and `hub doctor` diagnostics.
  - Task history is mirrored to public GitHub issues and checked by `src/guard.js` (AH-0115).
- **Vendor terms** (`docs/compliance/vendor-terms-log.md`, checked 2026-12-12):
  - All five AI CLIs run natively on the person's own subscriptions. Local OS cleanup of a finished/failed/timed-out job's own leftover child processes changes no CLI binary, sign-in, plan, billing, or parallel limit, and supports vendor terms ("ordinary, individual usage") by preventing 17-hour orphaned sandboxes. Independent daemons (`codex app-server`, interactive sessions, Grok daemon) are never targeted.

## Scope

In scope:
1. **End-of-job cleanup across all four end states (done, released, failed, timed out):**
   - **After runner exit** (normal completion, release, or crash): immediately terminate any surviving processes in the job's process group and session, plus any verified tracked descendants (matching `procStart`) and, on Linux `hub-job`, processes owned by `jobs.runAs` still carrying this job's `HUB_RUN_ID`. Use `SIGTERM`, wait a short grace period, then `SIGKILL` survivors.
   - **While runner is still alive after lease ends:**
     - On **done / phase / review / handoff / release** (task lease cleared): wait a bounded post-lease grace period so the AI CLI can flush output and exit cleanly (preserving AH-0219's slot-holding rule during that window), then stop and clean up its session/process group if it is still lingering.
     - On **failed / timed out** (stale lease reap, `publish()` abort in `supervisor.js:44`, or future AH-0196 `jobs.maxMinutes`): stop and clean up immediately (`SIGTERM` -> grace -> `SIGKILL`).
   - **Both execution modes:** single-user mode (Linux, macOS, Windows via `src/supervisor.js` + `src/jobs.js`) and separate-account Linux mode (`jobs.runAs` via `scripts/hub-job` self-cleanup on exit + `hub-job stop --run <runId>`).
2. **Recording what was killed:**
   - Append full per-process cleanup details (PID, command, PGID/SID, signal, outcome) to the local job log (`mode 0600`).
   - When at least one process had to be killed, also record a concise task history note listing only safe fields (PID, program base name via `programName()`, signal, outcome — never raw full `argv` or local paths, and passed through `src/guard.js`) so public GitHub issue comments cannot leak secrets or paths. Stay silent in task history when a job exits cleanly with no leftovers.
3. **`hub doctor` leftover runner-sandbox reporting:**
   - Pair with AH-0219's `jobs.countUnregistered` scan (and AH-0312's cross-UID fix on Linux) so `hub doctor` clearly lists leftover runner-sandbox processes (`codex-linux-sandbox`, etc.) with no matching live job, including PID, start time, command/subtree summary, and actionable stop command (noting the user under `jobs.runAs`).
   - Update doctor's fixed "hub never stops it itself" wording to reflect `jobs.cleanup`, and emit a `fix` line when `jobs.cleanup` is disabled or invalid.
4. **Documented setting(s):**
   - `jobs.cleanup`: `"kill"` (default), `"report"` (log/record leftovers without sending signals), or `"off"` (no post-job cleanup; `hub doctor` flags `fix`). Weakening from `"kill"` to `"report"` or `"off"` requires a person in an interactive terminal (`person-to-turn-off`), matching `guard.secrets` and `workflows.requireCi`.
   - Bounded grace settings (exact defaults finalized in spec): `jobs.cleanupGraceSeconds` (default `5`, e.g. `1..60`, `SIGTERM` to `SIGKILL`) and `jobs.postLeaseGraceSeconds` (default `60`, e.g. `0..300`, clean-exit window after lease clears).
   - Register in `src/settings.js` (`SETTINGS_SCHEMA`, `RULES_REGISTER`), expose via `hub config`, and document in `docs/settings.md`, `docs/rules.md`, and `README.md`.

Out of scope:
- Wall-clock job time limits (`jobs.maxMinutes`) and retry backoff — owned by **AH-0196** (which will call AH-0224's stop/cleanup primitive).
- Fixing cross-UID `/proc` scanning for `jobs.runAs` — owned by **AH-0312** (dependency for live `pvm-ai` doctor/supervisor visibility of `hub-ai` processes).
- Automatically killing unregistered processes that have no job reservation/runId (they remain reported by `hub doctor` and block dispatch per AH-0219, so hub never kills a user's manual session or an unrelated daemon).
- Adding native Node add-ons (e.g., Windows Job Objects or Linux cgroup bindings) or changing `/etc/sudoers.d/zz-agent-hub`.

## Rough steps

1. **Spec (`docs/specs/AH-0224-job-process-cleanup.md`):** Define exact setting keys, bounds, defaults, authorization, cleanup state machine (done/released vs failed/timed-out), PID-reuse verification rules, `scripts/hub-job` CLI contract (`start --cleanup ...`, `stop --run ...`), log/history formats, `hub doctor` messages, and test matrix.
2. **Core cleanup & settings (`src/jobs.js`, `src/settings.js`):** Add `jobs.cleanup` (and grace) settings to `SETTINGS_SCHEMA`/`RULES_REGISTER` and `jobSettings()`; add `cleanupJobProcesses()` with `procStart` verification on POSIX (`pgid`/`sid`/verified descendants; add `sess` on macOS `ps` if available) and Windows (verified tracked PIDs + `taskkill /T`); update `jobDoctorChecks()` for leftover runner-sandbox processes and disabled cleanup.
3. **Linux `jobs.runAs` wrapper (`scripts/hub-job`, `src/runas.js`):** Record leader PID and `procStart` in `$home/.hub-jobs/<runId>.meta` (0600); replace the infinite `while kill -0 -- -"$job"` loop on line 82 with session/group/`HUB_RUN_ID` cleanup (`SIGTERM` -> grace -> `SIGKILL`) and structured cleanup output; add `hub-job stop --run <runId>` for operator-triggered stops (lingering post-lease, `publish()` abort, reaped/timed-out runs).
4. **Supervisor & dispatch wiring (`src/supervisor.js`, `src/dispatch.js`):** Call cleanup in `supervisor.js` on runner exit, post-lease grace expiry, and `publish()` abort (fixing line 44 under `jobs.runAs`); invoke stop/cleanup when `dispatch.js` reaps a still-alive expired/timed-out lease; write full report to job log and safe summary to task history only when processes were killed.
5. **Tests & docs (`test/unit.test.js`, `test/firestore.test.js`, `docs/settings.md`, `docs/rules.md`, `README.md`, `docs/compliance/vendor-terms-log.md`):**
   - Unit tests for settings/validation/person-only weakening, POSIX group/session/descendant cleanup, PID-reuse safety, non-targeting of `codex app-server`, `hub-job` cleanup/stop script tests (Linux/POSIX), `hub doctor` leftover sandbox checks, and redacted task-history formatting.
   - Integration test (detached child spawning a background survivor process) verifying cleanup kills the orphan, logs it, records it on the task, and frees the slot; verify AH-0219's lingering-job regression still passes.
   - Add a dated entry to `docs/compliance/vendor-terms-log.md` when the `scripts/hub-job`/`supervisor.js` changes land.
6. **Runbook & deploy (requires Casey's `hub task approve AH-0224 deploy`):** Install updated `/usr/local/libexec/hub-job` on `pvm-ai`, restart hub services, and verify live with a test job that spawns a lingering child (and after AH-0312 lands, verify `hub doctor` lists a simulated orphaned `codex-linux-sandbox` owned by `hub-ai` while leaving `codex app-server` untouched).

## Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| **Escaped `setsid` sandboxes (like `codex-linux-sandbox`)** leave the job's PGID/SID and reparent to PID 1, and a sandbox might scrub `HUB_RUN_ID`. | Three layers: (1) kill PGID + SID; (2) kill verified descendants snapshotted by `supervisor.js` while the runner was alive + `HUB_RUN_ID` match inside `hub-job`; (3) AH-0219/AH-0312 `jobs.countUnregistered` + `hub doctor` backstop holds the slot and flags any escapee. Verify live on `pvm-ai` whether `codex-linux-sandbox` retains `HUB_RUN_ID`. |
| **PID reuse** could cause hub to signal an unrelated process. | Always compare OS `procStart` before signalling individual PIDs or a leader PID; never kill by broad process name (`pkill`). |
| **Killing independent daemons or user sessions** (`codex app-server`, Grok daemon, interactive CLI). | Cleanup targets only the ended job's own session/process group, verified descendants, and `HUB_RUN_ID` matches. `hub-job run` (used for `codex app-server` usage checks) does not set `HUB_RUN_ID`. Unregistered processes are reported by `hub doctor`, never auto-killed. |
| **Cutting off a runner mid-exit** right after `hub done` / `hub task phase`. | Apply `jobs.postLeaseGraceSeconds` when a task lease clears while the runner is still alive; kill immediately only after the runner exits (orphans only) or on failure/timeout/post-lease grace expiry. |
| **Cross-UID blindness on `pvm-ai`** (`AH-0312` / `n-bppnu`). | `hub-job` self-cleanup and `hub-job stop` run as `hub-ai` and work immediately; operator-side `hub doctor` visibility and supervisor descendant tracking on `pvm-ai` depend on AH-0312 landing before live acceptance. |
| **Windows lacks POSIX sessions/PGIDs.** | Kill verified tracked descendants (matching `CreationDate`) via tree kill; document that reparented un-snapshotted orphans fall back to `jobs.countUnregistered` / `hub doctor`. |
| **Secret or local-path leaks in GitHub issue comments.** | Task history records only PID, `programName()`, signal, and outcome (never raw `argv`), routed through `src/guard.js`. Full command lines stay in the local `0600` job log. |

## Verdict

**Go.** No blockers and no user-decision questions are open. The fix is technically sound for both single-user and `jobs.runAs` setups without modifying sudoers or weakening isolation, pairs cleanly with AH-0219, AH-0164, AH-0312, and AH-0196, and stays strictly within every vendor's terms.
