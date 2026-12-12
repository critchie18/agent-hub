# AH-0180 — Enforce usage caps when readings go stale

Implements the [AH-0180 plan](../plans/AH-0180-claude-usage.md). Every behavior below has a check ID (`C1`, `C2`, ...) listed in the final table. Tests use fake vendor CLIs and an injected clock; no real subscription call runs in CI. Revision 2 answers Antigravity's review of revision 1 (all seven points).

## Terms

- **Capped agent:** `routing.maxUsedPercent` is a valid number 0–100, or `routing.reservePercent.<agent>` is a number greater than 0 (the existing `usesUsage`/`usageBlock` definition, per agent).
- **Usable reading:** `normalizeUsage` returns `status: ok` (observation within `USAGE_TTL_MS`, 15 min), and the reading has at least one window with a finite `usedPercent` in 0–100 whose `resetsAt` is absent or in the future.
- **Complete Claude reading:** a usable reading that covers *both* the 5-hour and weekly windows, each observed within `USAGE_TTL_MS`.
- **Hold:** the job is not given to that agent this pass; it stays queued with a reason. A hold is not a failure and does not count against retry limits or review breakers.

## 1. Claude jobs emit a structured stream

`RUNNERS.claude.args` (`src/delegate.js`) adds `--output-format stream-json --verbose` after `-p <prompt>` for every Claude job (work, rework and review). All other flags and their order are unchanged. Other vendors' commands are unchanged.

The job is launched with stdout/stderr going to a pipe that a Hub **stream observer** reads, instead of straight to the log file. Under `jobs.runAs` the pipe is the stdout of the `sudo ... hub-job start` process the supervisor already spawns, so the observer needs no wrapper change. The observer:

- Is created by the detached supervisor (`src/supervisor.js`), so it outlives the dispatching command (CLI, MCP or daemon) and ends when the runner exits. It adds no new lease, error or liveness behavior: the exit code, the `runFailed`/`runStarted` calls, the process-group tracking and the job-register reservation are exactly as before. If the observer throws or its pipe closes early it drains the pipe and the job continues; observer failure never fails or kills a job.
- **Flushes before the supervisor moves on.** The supervisor awaits the observer's `done()` promise (stdout fully read, last event applied, snapshot write finished or skipped; bounded at 5 s) *before* it removes the reservation (`retire`, `src/supervisor.js` ~lines 120–128) and before it calls the follow-up `dispatch()`. The next pass therefore sees this job's reading and never races it.
- Splits stdout into lines across arbitrary chunk boundaries (a line may arrive in many chunks; many lines in one chunk). A line over 1 MiB is discarded unparsed and counted. Only lines that parse as a JSON object whose top-level `type` is `rate_limit_event`, or (for the limit signals below only) a top-level `result` event, are used. Every other line (assistant text, tool calls and results, `system`, unparseable text) is dropped without being stored, logged or echoed.
- Writes to the job log only fixed lines: `claude job started`, `usage observed: five_hour <n>%, seven_day <n>%` or `usage not reported by this Claude Code version`, `claude job finished (exit <code>)`, and the failure lines below. Nothing from the stream, stderr, the prompt, tool payloads or environment is written to the log, the snapshot, notes or errors. Raw stderr is discarded.
- **Usage-limit detection keeps working.** On main the job's own output is in the log, so `detectUsageLimit` (`src/usage-limit.js`) pauses Claude when a job hits its plan limit instead of counting a failed run or tripping the review breaker. With the stream out of the log the observer must write the one line the classifier recognises and must not add a line that suppresses it (`OTHER_ERROR` matches the word `failed`, so a closing `claude job failed` would hide a limit line before it). Rules:
  - **Structured trigger, and only this:** a top-level `rate_limit_event` whose `rate_limit_info.status` is exactly `rejected`, or a `result` event with `is_error: true` and a numeric top-level `api_error_status` of `429`. No message text is read for this decision.
  - **Fixed line:** `claude usage limit reached` (matches the existing "usage limit reached" pattern; contains no `OTHER_ERROR` or `NOT_AI_LIMIT` word). It is written **last**, after the exit line, so it lies inside the classifier's closing lines.
  - **Other failures:** when the trigger did not fire and the exit code is non-zero, write `claude job failed (exit <code>)` (never when a limit line is written). A `result` event with `is_error: true` also writes at most one line chosen by its top-level `subtype` from an allowlist: `error_max_turns` → `claude job stopped: ran out of turns`; `error_during_execution` → `claude job stopped: error while running`; any other or missing `subtype` → no extra line. The subtype string itself is never copied.
  - A usage-limit exit from a Claude Code version that emits neither structured signal is handled by the existing exit-code path (a failed run), exactly as an empty log would be; this is recorded as a known limit.

## 2. Reading a rate-limit event

For each `rate_limit_event`, in `src/claude-usage-stream.js` (new, pure, exported for tests):

1. **Primary source:** `rate_limit_info.unifiedWindows`, an object that may contain `five_hour` and `seven_day`. For each present window: `utilization` must be a finite number in `[0, 1]`; the snapshot value is `used_percentage = round(utilization × 100, 1 decimal)`. `resetsAt` must be a finite positive Unix-seconds number, kept as `resets_at`; an invalid `resetsAt` drops the reset time but keeps the percentage (a missing reset time falls back to the existing weekly-reset estimate in `normalizeUsage`).
2. **Fallback:** where a window is absent from `unifiedWindows` (or `unifiedWindows` is missing/not an object), use `rate_limit_info.utilization` and `rate_limit_info.resetsAt` only when `rate_limit_info.rateLimitType` is exactly `five_hour` or `seven_day`; it fills that window only.
3. Unknown `rateLimitType` values, extra windows (for example `seven_day_opus`), non-finite, negative, `> 1`, string or boolean utilization are ignored for that window. If neither source yields a valid window the event is ignored ("missing or malformed"); it never writes and never refreshes freshness.
4. **Observation time:** the observer's clock when the event is read (the actual observation time), not the job's start time.

## 3. Snapshot writer

`writeClaudeSnapshot({ home, windows, observedAt })` in `src/usage.js` is shared by `hub statusline` and the observer.

- Same file and shape as today: `claude-usage.json` with `at`, `observedAt`, `five_hour`, `seven_day` (each `{ used_percentage, resets_at }` or null). `hub statusline` is changed to call this writer (its output and exit code are otherwise unchanged).
- Atomic: write a private temp file in the same folder (mode 0600) and `rename` over the target. Concurrent writers (observer, statusline, two jobs) never leave a torn file.
- Read–merge–write under a short-lived lock file (`claude-usage.json.lock`): bounded retry up to 2 s; a lock older than 10 s is treated as stale, removed and retried once; if the lock still can't be taken the update is skipped silently. Any lock, write or rename error is swallowed: `hub statusline` still prints its line and exits 0, and a job never fails because of the snapshot.
- Per window, a new value replaces the stored one only when its observation time is not older than the stored window's. The snapshot keeps a per-window `observedAt` (new fields `five_hour.observedAt`, `seven_day.observedAt`; readers that ignore them still work). A partial event (one window) refreshes only that window; the other keeps its own older time and so goes stale on its own. Top-level `observedAt` is the newest window time (so `readUsage` and old readers keep working).
- `readClaudeSnapshot`/`parseClaude` treat each window as usable only if its own observation time (falling back to the top-level one for old snapshots) is within `USAGE_TTL_MS`. A stale window is dropped from the reading and named in the reason.
- **Expired windows are not dropped here.** `parseClaude`/`normalizeUsage` keep a window whose reset time has passed, so `formatUsage` keeps its ", has reset since" text (`src/usage.js` ~427) and the `Usage unavailable (snapshot stale, age ...)` wording (~434) is neither changed nor double-wrapped. Past-reset windows are filtered out only in `routingUsage` and `usageHold`.
- The file never contains prompts, tool text or tokens. Hub never reads Claude credential files (AH-0166).

## 4. Candidate eligibility when a reading is missing

New shared helper `usageHold(agent, routing, usage, readings)` in `src/routing.js`. It is evaluated at the **same place and with the same inputs as `usageBlock`** (the `blocked`/`waitsForLimit` path in `src/dispatch.js` ~lines 107–131, plus rework's assigned-worker path ~274 and the review-retry path ~202), so every surface (dispatch, `hub run`, `hub usage`, `hub status`, queue explanations, outages) gives the same answer, and AH-0163 gets one freshness check to reuse. It returns `null` (eligible) or a reason string, and runs after the existing `usageBlock` and the out/guard/kind checks.

| Agent state | Result |
| --- | --- |
| Not capped | Eligible. Missing/stale/partial reading is surfaced as a note, never blocks. Ranking keeps today's fallback place (missing reading = Infinity headroom); the note says why (`usage reading unavailable: <reason>`). |
| Capped, usable reading, no threshold breached | Eligible. Boundaries are exact: with reserve R a window is blocked at `usedPercent >= 100 − R` (existing), with max M at `usedPercent > M` (existing). |
| Capped, any known window breaches | Held by `usageBlock` even when the reading is partial (a breach in any fresh window always holds). |
| Capped, no usable reading (missing, stale, unreadable, expired window, malformed) | **Held (fail closed)**: `<agent> usage reading unavailable (<reason>); waiting for a fresh reading`, `<reason>` being the `normalizeUsage` text (`snapshot stale, age 3h 2m`, `invalid or missing observation time`, `window reset time has passed`, `no usage numbers reported`, ...). |
| Capped Claude, partial reading (one fresh window, none breaching) | **Held**: `claude usage covers only the <5-hour|weekly> window; waiting for both`. |
| Capped Codex, Antigravity, Grok, Muse | A usable reading is enough (their own calls report their windows at once). Missing/unavailable is held as above. Grok without an account percentage and Muse without numbers are held while capped and eligible while uncapped. |

`routingUsage` keeps dropping non-ok rows from the ranking map, and additionally returns the dropped rows' reasons (`routingUsageReasons`) so a hold has a reason that survives selection.

### Which setting governs a hold

A hold is a usage **limit**, not busyness. `usageHold` plugs into the same limit check as `usageBlock` and is governed by **`models.whenLimited`** (`wait` | `next-ai`, default `next-ai`), **never `roles.whenBusy`** (which applies only to AIs that are busy, `src/dispatch.js` ~117, `src/settings.js` ~301). Concretely:

- `models.whenLimited = next-ai` (default): a held first-choice AI is skipped like an out-of-usage AI; the next ranked AI of a *different vendor* takes the job under the existing routing and review rules (a reviewer is never the author's vendor; this change does not relax that). Claude-primary tasks therefore do not stall by default.
- `models.whenLimited = wait`: the job waits for the held first-choice AI via `waitsForLimit`, whose reason text becomes `waiting for <ai>, the first choice for this step, to have usage again (<hold reason>; models.whenLimited is wait)`.
- **Assigned and returned workers** (`t.assignee`, `t.returnedTo`, dispatch ~270–280): a held assigned worker is skipped the way a usage-blocked one is today (same code path, `usageBlock` → `usageBlock || usageHold`), and the task falls to the ranked fallback under `models.whenLimited`; reason `skipped <ai>: <hold reason>`.
- **Interrupted review retries** (`t.reviewRetry.agent`, ~146/202): the retry stays with that AI only while it is not held; a held retry AI waits (it must not switch AIs mid-review, GH-355), reason as above, and does not count against the review breaker.
- A held Claude never gets a job through any path (CLI, MCP, daemon, `askRun`), including a review whose only eligible reviewer is Claude: that review waits.

### Antigravity allowances

Antigravity is routed by `applyAllowances` (`src/routing.js` ~60–92), which can delete the agent's row (primary family has no windows) or synthesise `{ usedPercent: 0, windows: [] }` for an unused `whenOut` allowance. `usageHold` for Antigravity is evaluated in two steps:

1. **Freshness on the raw normalized reading** (before `applyAllowances`): if the raw reading is not usable (stale/missing/unreadable/expired) and Antigravity is capped, it is held. This can't be bypassed by an allowance synthesising zeros.
2. **Thresholds on the post-allowance map** (what `usageBlock` already sees). A genuinely fresh reading in which a family has no windows because `agy` reports "no quota in use yet" counts as **fresh and zero-used** for that family (nothing is used), so a capped Antigravity with one family fresh and the other unused is eligible on the family its next job runs on, and a synthesised unused `whenOut` allowance is eligible. A fresh reading never becomes a hold only because one family is empty.

## 5. Claude policy setting

New validated setting `routing.claudeUsage` (registered in `src/settings.js`, shown by `hub config`, documented in `docs/settings.md`, README settings and `hub help`):

| Key | Values | Default | Scope | Authorization |
| --- | --- | --- | --- | --- |
| `routing.claudeUsage.refresh` | `wait` or `probe` | `wait` | `local` (this computer's `config.json`) | `person-to-turn-on` (setting `probe` needs the person in an interactive terminal; through the API it is refused with the command to run; unsetting or `wait` is open to automation) |
| `routing.claudeUsage.probeCooldownMinutes` | integer 5–1440 | `60` | `local` | `any` |

`probe` spends the person's Claude subscription automatically, so an AI may not turn it on by itself; this follows the existing `person-to-turn-on` pattern. **Business question for Casey** (recorded as a hub question, work carries on): is that the right level, or may an AI enable it? The spec ships the safer choice.

- Invalid values (wrong type, unknown string, out of range) are rejected by `hub config set`; a bad value already in a file is reported by `hub config`/`hub doctor` and the **default** is used. Dispatch never throws on it.
- `wait`: a capped Claude with an incomplete reading is held until an interactive Claude Code session (status line) or a Claude job's stream supplies one. Hub makes no Claude call to refresh.
- `probe`: opt-in. When a capped Claude candidate is otherwise eligible (right kind, role, runner on this computer, subscription sign-in check passed, no `usageBlock`, no guard hold, not out of usage, no allowance hold, capacity free) but its reading is incomplete, dispatch runs **one** probe, then re-evaluates.

**The probe command.** One native `claude -p` turn: `-p "Reply with the single word ok." --output-format stream-json --verbose --max-turns 1 --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --model <m>`, 60 s timeout.

- **Hooks and settings isolation:** `--settings '{"hooks":{}}'` is *not* enough (it merges with user settings). The probe uses `--setting-sources ""` (load no user/project/local settings) **and** `--settings '{"disableAllHooks":true}'`, with `--strict-mcp-config` and no `--mcp-config` so no MCP server loads. Hub hooks therefore can't fire. The implementation first checks these flags exist in the installed `claude --help`; if a flag is unsupported the probe does not run and the candidate stays held with `claude usage probe unavailable: this Claude Code version lacks <flag>`.
- **Model:** the probe passes `--model` explicitly, resolved by the same `jobModel('claude', ...)` as a work job (so `models.perAi.claude` applies; default is the plan's cheap Sonnet alias, per n-addhs). It never inherits an interactive `Opus` default.
- **Where it runs, without `jobs.runAs`:** cwd is a fresh private (0700) empty folder `<hubDir>/probe/<id>/` outside every project, removed afterwards; environment is the same filtered one job runs use (`runnerEnv`).
- **Where it runs, with `jobs.runAs`:** the operator's 0700 `<hubDir>/probe/` is not readable by the AI user, and `hub-job run` uses its own fixed env (`env -i`, AI user's `HOME`), so the probe runs through `asJobUser(user, 'claude', args, { timeoutMs: 60000 })` (`src/runas.js`, the same `hub-job run` the sign-in check uses; no wrapper change). Its cwd is a fresh empty `0755` folder created with `mkdtemp` under the OS temp folder (traversable by the AI user, outside any project), removed afterwards. Because the AI user's Claude has its own home and its own sign-in, the probe measures that same subscription window, and the reading lands in the snapshot through the operator-side observer reading the `sudo` pipe (as in §1).
- Its stream goes through the same observer (§1–3); nothing else is stored.
- **Shared and rate-limited:** one probe serves all candidates in a pass; a cooldown timestamp `<hubDir>/claude-probe.json` is written atomically after every attempt, success or not; no probe starts while `now − lastAttempt < probeCooldownMinutes`; the cooldown survives dispatch invocations and daemon restarts; a clock that moved backwards (`now < lastAttempt`) counts as in cooldown.
- **Local-only and never from read-only paths:** never on another computer than the one that would run the job; never when Claude is guarded, held, out, or not signed in; never from `hub usage`, `hub status`, `hub doctor` or the queue explanation (`explainQueue`). Those only report: `a probe would run at next dispatch` when `refresh` is `probe`, the candidate is otherwise eligible, and the cooldown has passed (this is the read-only equivalent; there is no `hub run --dry`).
- If the probe fails (non-zero exit, timeout, missing CLI, no `rate_limit_event`, partial reading) the candidate stays held with `claude usage probe did not return a complete reading; next attempt after <time>`; this is not a job failure.
- Probe cost is documented: one short turn of the person's own Claude subscription, at most once per cooldown.

## 6. Where every surface says why

All five vendors, not only Claude, show holds and fallbacks, from the same `usageHold` reasons.

- `hub run` and dispatch notes: `claude is waiting: usage reading unavailable (snapshot stale, age 3h 2m); open Claude Code interactively or set routing.claudeUsage.refresh to probe` (other vendors: `<ai> is waiting: usage reading unavailable (<reason>); it is capped by <reserve|max> ...`).
- `hub usage` (per row, every agent): the existing stale text stays, plus `held: capped (reserve 30%) and no fresh reading` when a cap applies, or `not capped, ordering uses fallback` otherwise. Partial Claude readings show the window that is present and name the missing one. `hub usage --json` gains one additive field per agent, `hold` (reason string or `null`) and `capped` (boolean); existing fields are unchanged.
- `hub status` (`src/cli.js` ~1569–1583): `usageBlocks` is built by iterating **all agents** (`Object.keys(RUNNERS)`), not only `usage.keys()`, so an agent with no reading at all still appears when held. Queue explanations and `outages` use the same reasons through the existing `usageBlocked` callback.
- Reasons keep the stale/missing/partial/expired-window distinction through candidate selection (no collapse to a generic "unavailable").

## 7. Compliance record and out of scope

Changing how Claude is run (stream mode, the opt-in probe) requires a dated entry in `docs/compliance/vendor-terms-log.md` (project rule). The same PR adds it: Claude is run only through its native CLI on the person's own subscription sign-in, no API key, no credential-file read, `-p` stream-json is a documented headless output format, and the opt-in probe is one short native turn per cooldown, off by default.

Out of scope (unchanged): AH-0124 report schemas and adapter redesign; AH-0177 cross-runner admission; AH-0163 rate-limit error handling beyond the limit line in §1; deployment; any API-key or credential-file use.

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
| C13 | Reader: per-window freshness (5-hour fresh, weekly 20 min old → weekly dropped and named stale); old-format snapshots still read; `formatUsage` still prints ", has reset since" for a past-reset window and `Usage unavailable (snapshot stale, age ...)` exactly once (no double wrap); `routingUsage`/`usageHold` (not the parser) drop the past-reset window. |
| C14 | `usageHold`: exact boundaries — reserve 30 holds at 70.0 and not at 69.9; max 90 holds at 90.1 and not at 90.0; both rules together. |
| C15 | `usageHold`: capped + stale / missing / unreadable / malformed / expired-window → held with the matching distinct reason, for each of the five vendors. |
| C16 | `usageHold`: capped Claude with only one fresh window and no breach → held; with a breach in the one known window → held by the breach reason. |
| C17 | `usageHold`: uncapped agent with no reading → eligible, fallback ordering unchanged, note says why; Grok without a percentage and Muse without numbers: held when capped, eligible when uncapped. |
| C18 | `nextJob`/dispatch: work, review and rework selection skip a held agent; under the default `models.whenLimited = next-ai` the job goes to a different-vendor eligible AI **even when `roles.whenBusy = wait`**; under `models.whenLimited = wait` the job waits with the §4 reason; a review is never given to the author's vendor; a held Claude never starts through CLI, MCP, daemon or `askRun`. |
| C18b | Assigned/returned worker held → skipped with `skipped <ai>: <reason>` and fallback under `models.whenLimited`; interrupted review retry (`t.reviewRetry.agent`) held → waits, does not switch AI, does not count toward the review breaker. |
| C19 | Settings: `routing.claudeUsage.*` list/get/set/unset; scope `local`; `refresh = probe` needs an interactive person (API refusal with the command to run), `wait`/unset open to automation; invalid values rejected on write and defaulted (with a doctor line) when already present; dispatch doesn't throw. |
| C20 | Probe (`probe`): runs exactly once per pass for several candidates; argv contains `--max-turns 1 --tools "" --strict-mcp-config --setting-sources "" --settings {"disableAllHooks":true}` and an explicit `--model` from `jobModel` (never omitted); cwd is a fresh empty folder outside every project; env filtered; a successful complete reading releases the hold in the same pass. A fake `claude` that writes a marker if a hook fires proves no hook ran. |
| C20b | Probe under `jobs.runAs`: goes through `asJobUser`/`hub-job run` (argv check with a fake wrapper), cwd is a 0755 temp folder the AI user can enter, not `<hubDir>/probe/`; the operator-side observer still records the reading. A claude without a required flag → probe skipped with the `lacks <flag>` hold reason. |
| C21 | Probe: cooldown persists across invocations; backwards clock counts as cooldown; failure/timeout/partial leaves Claude held with the next-attempt time. |
| C22 | Probe: never for a guarded, held, out, signed-out, wrong-kind or other-computer Claude; never from `hub usage`, queue explanation, status or doctor; `wait` (default) never probes. |
| C22b | Read-only output: with `refresh = probe`, an eligible capped Claude with an incomplete reading and cooldown passed shows `a probe would run at next dispatch` in `hub usage`/status/queue explanation and spawns nothing; during cooldown it shows the next-attempt time instead. |
| C23 | Output: `hub run`, `hub usage` (text and `--json` additive `hold`/`capped` fields, all five vendors), `hub status` (`usageBlocks` includes an agent with no reading, iterating all agents), outages and queue explanations show the same hold/fallback reasons; stale vs missing vs partial vs expired-window are distinguishable. |
| C24 | Docs: README settings table, `hub help` (`src/commands.js`), `docs/settings.md` mention the setting, default, probe cost and recovery steps (a test greps that the help/registry entry exists); `docs/compliance/vendor-terms-log.md` has a dated AH-0180 entry (stream mode, opt-in probe, no key/credential read) — a test greps for it. |
| C25 | Regression: `npm test` full suite passes, and GitHub CI passes on the spec-implementation PR. |
| C26 | Usage-limit detection (§1): a fake claude emitting a `rejected` `rate_limit_event`, or a `result` `is_error` with `api_error_status` 429, then exiting non-zero → log ends with `claude usage limit reached`, `detectUsageLimit` recognises it and pauses Claude (no counted failed run, no review-breaker trip). The same exit without a structured signal → `claude job failed (exit <code>)` and the ordinary failure path. A planted limit sentence in assistant text or a `result` message does not trigger it. A trailing `failed` line never follows a limit line. |
| C27 | Observer `result` handling: `is_error: true` with `subtype` `error_max_turns` / `error_during_execution` → their fixed lines; an unknown `subtype` → no extra line and the subtype text appears nowhere. |
| C28 | Supervisor ordering: with a slow observer flush, `retire()` and the follow-up `dispatch()` run only after the snapshot is written (the follow-up pass sees the new reading), and a flush that exceeds 5 s is abandoned without hanging the supervisor. |
| C29 | Lock: a lock file older than 10 s is recovered and the write succeeds; a held fresh lock past 2 s makes the update skip silently; `hub statusline` still prints and exits 0 on lock, write and rename errors. |
| C30 | Antigravity: raw stale reading + capped → held even though `applyAllowances` would synthesise zeros; fresh reading with one family empty ("no quota in use yet") → eligible, and a synthesised unused `whenOut` allowance → eligible; a capped family over its threshold is still held by `usageBlock`. |
