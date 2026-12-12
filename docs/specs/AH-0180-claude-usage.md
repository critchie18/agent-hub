# AH-0180 — Enforce usage caps when readings go stale

Implements the [AH-0180 plan](../plans/AH-0180-claude-usage.md). Every behavior below has a check ID (`C1`, `C2`, ...) listed in the final table. Tests use fake vendor CLIs and an injected clock; no real subscription call runs in CI.

## Terms

- **Capped agent:** `routing.maxUsedPercent` is a valid number 0–100, or `routing.reservePercent.<agent>` is a number greater than 0 (the existing `usesUsage`/`usageBlock` definition, per agent).
- **Usable reading:** `normalizeUsage` returns `status: ok` (observation within `USAGE_TTL_MS`, 15 min), and the reading has at least one window with a finite `usedPercent` in 0–100 whose `resetsAt` is absent or in the future.
- **Complete Claude reading:** a usable reading that covers *both* the 5-hour and weekly windows, each observed within `USAGE_TTL_MS`.
- **Hold:** the job is not given to that agent this pass; it stays queued with a reason. A hold is not a failure and does not count against retry limits or review breakers.

## 1. Claude jobs emit a structured stream

`RUNNERS.claude.args` (`src/delegate.js`) adds `--output-format stream-json --verbose` after `-p <prompt>` for every Claude job (work, rework and review). All other flags and their order are unchanged. Other vendors' commands are unchanged.

The job is launched with stdout/stderr going to a pipe that a Hub **stream observer** reads, instead of straight to the log file. The observer:

- Is created by the detached supervisor (`src/supervisor.js`), so it outlives the dispatching command (CLI, MCP or daemon) and ends when the runner exits. It adds no new lease, error or liveness behavior: the exit code, the `runFailed`/`runStarted` calls, the process-group tracking and the job-register reservation are exactly as before. If the observer throws or its pipe closes early it drains the pipe and the job continues; observer failure never fails or kills a job.
- Splits stdout into lines across arbitrary chunk boundaries (a line may arrive in many chunks; many lines in one chunk). A line over 1 MiB is discarded unparsed and counted. Only lines that parse as a JSON object whose top-level `type` is `rate_limit_event` are used. Every other line (assistant text, tool calls and results, `result`, `system`, unparseable text) is dropped without being stored, logged or echoed.
- Writes to the job log only fixed lifecycle lines (`claude job started`, `claude job finished (exit <code>)`, `usage observed: five_hour <n>%, seven_day <n>%` or `usage not reported by this Claude Code version`) and, on a non-zero exit, `claude job failed (exit <code>)`. Nothing from the stream, stderr, the prompt, tool payloads or environment is written to the log, the snapshot, notes or errors. Raw stderr is discarded.
- Treats the runner's own failure detection (usage-limit text in the log, `src/usage-limit.js`) carefully: the usage-limit classifier needs text. The observer therefore passes the job's result to it as one fixed token: when a `result` event has `is_error: true` the observer reads only its top-level `subtype` (matched against a short allowlist such as `error_during_execution`, `error_max_turns`) and the observer writes the matching fixed line. It never copies the event's message text. If the classifier can't recognise a usage-limit exit from the fixed lines, the existing exit-code handling applies (no regression versus an empty log).

## 2. Reading a rate-limit event

For each `rate_limit_event`, in `src/claude-usage-stream.js` (new, pure, exported for tests):

1. **Primary source:** `rate_limit_info.unifiedWindows`, an object that may contain `five_hour` and `seven_day`. For each present window: `utilization` must be a finite number in `[0, 1]`; the snapshot value is `used_percentage = round(utilization × 100, 1 decimal)`. `resetsAt` must be a finite positive Unix-seconds number, kept as `resets_at`; an invalid `resetsAt` drops the reset time but keeps the percentage (a missing reset time falls back to the existing weekly-reset estimate in `normalizeUsage`).
2. **Fallback:** where a window is absent from `unifiedWindows` (or `unifiedWindows` is missing/not an object), use `rate_limit_info.utilization` and `rate_limit_info.resetsAt` only when `rate_limit_info.rateLimitType` is exactly `five_hour` or `seven_day`; it fills that window only.
3. Unknown `rateLimitType` values, extra windows (for example `seven_day_opus`), non-finite, negative, `> 1`, string or boolean utilization are ignored for that window. If neither source yields a valid window the event is ignored ("missing or malformed"); it never writes and never refreshes freshness.
4. **Observation time:** the observer's clock when the event is read (the actual observation time), not the job's start time.

## 3. Snapshot writer

`writeClaudeSnapshot({ home, windows, observedAt })` in `src/usage.js` is shared by `hub statusline` and the observer.

- Same file and shape as today: `claude-usage.json` with `at`, `observedAt`, `five_hour`, `seven_day` (each `{ used_percentage, resets_at }` or null). `hub statusline` is changed to call this writer (its behavior otherwise unchanged, including never failing).
- Atomic: write a private temp file in the same folder (mode 0600) and `rename` over the target. Concurrent writers (observer, statusline, two jobs) never leave a torn file.
- Read–merge–write under a short-lived lock file (`claude-usage.json.lock`, bounded retry up to 2 s, stale after 10 s; on lock failure the update is skipped silently): per window, a new value replaces the stored one only when its observation time is not older than the stored window's observation time. The snapshot keeps a per-window `observedAt` (new fields `five_hour.observedAt`, `seven_day.observedAt`; readers that ignore them still work). A partial event (one window) refreshes only that window; the other window keeps its own older time and so goes stale on its own. Top-level `observedAt` is the newest window time (this keeps `readUsage` and old readers working).
- `readClaudeSnapshot`/`parseClaude` treat each window as usable only if its own observation time (falling back to the top-level one for old snapshots) is within `USAGE_TTL_MS`. A stale window is dropped from the reading and named in the reason.
- An event older than what is stored never replaces it. The file never contains prompts, tool text or tokens. Hub never reads Claude credential files (AH-0166).

## 4. Candidate eligibility when a reading is missing

New shared helper `usageHold(agent, routing, usage, readings)` in `src/routing.js` (used by dispatch, `hub run`, `hub usage`, status and queue explanations, so every surface gives the same answer; it also gives AH-0163 a single freshness check to reuse). It returns `null` (eligible) or a reason string. It runs after the existing `usageBlock` and the existing out/guard checks.

| Agent state | Result |
| --- | --- |
| Not capped | Eligible. Missing/stale/partial reading is surfaced as a note, never blocks. Ranking: missing reading keeps today's "fallback order" place (Infinity headroom); the reason text says why (`usage reading unavailable: <reason>`). |
| Capped, usable reading, no threshold breached | Eligible. Boundaries are exact: with reserve R a window is blocked at `usedPercent >= 100 − R` (existing), with max M at `usedPercent > M` (existing). |
| Capped, any known window breaches a threshold | Held by `usageBlock` even when the reading is partial (a breach in any fresh window always holds). |
| Capped, no usable reading (missing, stale, unreadable, expired window, malformed) | **Held (fail closed)**: reason `<agent> usage reading unavailable (<reason>); waiting for a fresh reading` where `<reason>` is the `normalizeUsage` text (`snapshot stale, age 3h 2m`, `invalid or missing observation time`, `window reset time has passed`, `no usage numbers reported`, ...). |
| Capped Claude, partial reading (only one fresh window, none breaching) | **Held**: `claude usage covers only the <5-hour|weekly> window; waiting for both`. |
| Capped Codex, Antigravity, Grok, Muse | A reading that is usable is enough (these vendors report their own windows in one call). Missing/unavailable is held as above. Grok without an account percentage and Muse without numbers are therefore held while capped and eligible while uncapped. |

`routingUsage` keeps dropping non-ok rows from the ranking map, but now also returns the dropped rows' reasons (second return value / `routingUsageReasons`) so a hold has a reason that survives selection.

Hold semantics inside `nextJob` (`src/dispatch.js`): a held agent is skipped like a busy or out-of-usage agent. A task whose assigned/first-choice AI is held waits (reason in the queue: `waiting for claude: usage reading unavailable ...`) when `roles.whenBusy`/`models.whenLimited` is `wait`; otherwise the next ranked AI of a *different vendor* takes it under the existing routing and review rules (a reviewer is never the author's vendor; this change does not relax that). A held Claude never gets a job through any path, including `askRun` and the daemon, and including work whose only eligible reviewer is Claude: that review waits.

## 5. Claude policy setting

New validated setting `routing.claudeUsage` (registered in the settings registry, shown by `hub config`, documented in `docs/settings.md`, README settings and `hub help`):

| Key | Values | Default |
| --- | --- | --- |
| `routing.claudeUsage.refresh` | `wait` or `probe` | `wait` |
| `routing.claudeUsage.probeCooldownMinutes` | integer 5–1440 | `60` |

- Invalid values (wrong type, unknown string, out of range) are rejected by `hub config set`; a bad value already in a file is reported by `hub config`/`hub doctor` and the **default** is used. Dispatch never throws on it.
- `wait`: a capped Claude with an incomplete reading is held until an interactive Claude Code session (status line) or a Claude job's stream supplies one. No Claude call is made by Hub to refresh.
- `probe`: opt-in. When a capped Claude candidate is otherwise eligible (right kind, role, runner on this computer, subscription sign-in check passed, no `usageBlock`, no guard hold, not out of usage, no allowance hold, capacity free) but its reading is incomplete, dispatch runs **one** probe, then re-evaluates:
  - one native `claude -p` turn, `--output-format stream-json --verbose`, `--max-turns 1`, `--tools ""` (no tools), hooks and MCP disabled for the turn (`--settings` with empty hooks and `--strict-mcp-config`), a fixed short prompt (`Reply with the single word ok.`), cwd a fresh private empty folder under `<hubDir>/probe/` outside any project, default model unchanged, 60 s timeout, run with the same environment filters as job runs;
  - its stream goes through the same observer (§1–3); nothing else is stored;
  - one probe is shared by all candidates in the pass (a task list never causes two probes); a cooldown timestamp `<hubDir>/claude-probe.json` is written (atomically) after every attempt, success or not, and no probe starts while `now − lastAttempt < probeCooldownMinutes`; the cooldown survives dispatch invocations and daemon restarts, and a clock that moved backwards (`now < lastAttempt`) counts as in cooldown;
  - the probe is local-only: never on a computer other than the one that would run the job, never when Claude is guarded, held, out, or not signed in, and never from read-only paths (`hub usage`, `hub run --dry`/queue explanations, `hub status`, `hub doctor`), which only report ("a probe would run at next dispatch" when `probe` is set and the cooldown has passed);
  - if the probe fails (non-zero exit, timeout, missing CLI, no `rate_limit_event`, partial reading) the candidate stays held with reason `claude usage probe did not return a complete reading; next attempt after <time>`; this is not a job failure.
- Probe cost is documented (one short turn of the user's own Claude subscription, at most once per cooldown).

## 6. Where every surface says why

- `hub run` and dispatch notes: `claude is waiting: usage reading unavailable (snapshot stale, age 3h 2m); open Claude Code interactively or set routing.claudeUsage.refresh to probe`.
- `hub usage`: the Claude row keeps its existing stale text and adds the hold line only when a cap applies (`held: capped (reserve 30%) and no fresh reading`) or `not capped, ordering uses fallback` otherwise. Partial Claude readings show the window that is present and name the missing one.
- `hub status` (`usageBlocks`), queue explanations and `outages` use the same `usageHold` reasons through the existing `usageBlocked` callback.
- Reasons keep the stale/missing/partial/expired-window distinction through candidate selection (no collapse to a generic "unavailable").

## 7. Out of scope (unchanged)

AH-0124 report schemas and adapter redesign; AH-0177 cross-runner admission; AH-0163 rate-limit error handling; deployment; any API-key or credential-file use.

## 8. Checks

Unless noted, the file is `test/claude-usage-stream.test.js` (parser, observer, writer) or `test/usage-hold.test.js` (routing/dispatch/settings/output), with fake `claude`, `codex`, `agy`, `grok`, `muse` executables on `PATH` and an injected clock.

| ID | Check |
| --- | --- |
| C1 | Claude's argv includes `--output-format stream-json --verbose` for work, rework and review; other vendors' argv unchanged (snapshot of each). |
| C2 | Parser: complete `unifiedWindows` (both windows) → `used_percentage` 0–100 and `resets_at`; boundaries 0, 1, 0.305 (→ 30.5). |
| C3 | Parser: only `five_hour` present → partial; only `seven_day` present → partial. |
| C4 | Parser: `unifiedWindows` missing + top-level `utilization`/`resetsAt` with `rateLimitType` `five_hour` or `seven_day` fills that window; unknown type, absent type → ignored. |
| C5 | Parser: malformed (NaN, negative, > 1, string, boolean, array, null `unifiedWindows`, bad `resetsAt`) → ignored or percentage kept without reset; never throws. |
| C6 | Parser: unrelated events (assistant, tool_use, tool_result, result, system, non-JSON text, a nested `rate_limit_event` inside a message) are ignored. |
| C7 | Observer: chunked output (one byte at a time; many lines in one chunk; split inside a multibyte character; line over 1 MiB) yields the same result. |
| C8 | Observer: raw text, tool payloads, a planted fake token in stream and stderr, and the prompt appear in neither the job log nor the snapshot nor any note/error; the log has only the fixed lines. |
| C9 | Observer failure (throws, early pipe close) does not fail the job, change its exit handling, lease, `runStarted`/`runFailed` calls, or process liveness; the runner is drained. |
| C10 | Detached completion: the dispatching command exits first; the supervisor's observer still writes the snapshot after the runner ends. |
| C11 | Writer: concurrent statusline and observer writes (many parallel) always leave valid JSON in the same shape; `hub statusline` output and snapshot shape unchanged. |
| C12 | Writer: an older observation never replaces a newer window; a partial update refreshes only its window; missing/malformed events never advance any `observedAt`. |
| C13 | Reader: per-window freshness (5-hour fresh, weekly 20 min old → weekly dropped and named stale); old-format snapshots still read; a reset time in the past drops that window. |
| C14 | `usageHold`: exact boundaries — reserve 30 holds at 70.0 and not at 69.9; max 90 holds at 90.1 and not at 90.0; both rules together. |
| C15 | `usageHold`: capped + stale / missing / unreadable / malformed / expired-window → held with the matching distinct reason, for each of the five vendors. |
| C16 | `usageHold`: capped Claude with only one fresh window and no breach → held; with a breach in the one known window → held by the breach reason. |
| C17 | `usageHold`: uncapped agent with no reading → eligible, fallback ordering unchanged, note says why; Grok without a percentage and Muse without numbers: held when capped, eligible when uncapped. |
| C18 | `nextJob`/dispatch: work, review and rework selection skip a held agent, wait or pass to a different-vendor eligible AI per `whenBusy`/`whenLimited`; a review is never given to the author's vendor; a held Claude never starts through CLI, MCP, daemon or `askRun`. |
| C19 | Settings: `routing.claudeUsage.*` list/get/set/unset; invalid values rejected on write and defaulted (with a doctor line) when already present; dispatch doesn't throw. |
| C20 | Probe (`probe`): runs exactly once per pass for several candidates; argv/env/cwd as specified (private empty folder outside projects, no tools, hooks and MCP off); a successful complete reading releases the hold in the same pass. |
| C21 | Probe: cooldown persists across invocations; backwards clock counts as cooldown; failure/timeout/partial leaves Claude held with the next-attempt time. |
| C22 | Probe: never for a guarded, held, out, signed-out, wrong-kind or other-computer Claude; never from `hub usage`, `hub run` queue explanation, status or doctor; `wait` (default) never probes. |
| C23 | Output: `hub run`, `hub usage`, `hub status`, outages/queue explanations show the same hold/fallback reasons; stale vs missing vs partial vs expired-window are distinguishable. |
| C24 | Docs: README settings table, `hub help` (`src/commands.js`), `docs/settings.md` mention the setting, default, probe cost and recovery steps (a test greps the help/registry entry exists). |
| C25 | Regression: `npm test` full suite passes, and GitHub CI passes on the PR. |
