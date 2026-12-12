# AH-0313 · Job history and workflow reports

[Approved plan](../plans/AH-0313-job-runs.md) · [Vendor constraints](../compliance/vendor-terms-log.md)

Count an attempt when the hub grants a job lease, even if launch fails.
Manual task edits, rejected dispatch candidates and interactive sessions without
a lease produce no attempt. History starts at rollout. Leave old logs, live
status (AH-0016), scheduling, limit enforcement and vendor invocation unchanged.

Each numbered case below defines behavior and its acceptance test. Use a fake
clock, synthetic CLI events, stub usage readers and isolated Firestore fixtures.
Run transaction races against the emulator. No live subscription is needed.

## Whose work was it?

1. **Lease race.** In the same transaction as `takeRun`, create
   `jobRuns/{runId}` with `schemaVersion=1`, `state=leased`, server
   `leasedAt` and a one-based `attempt` from a persistent counter on the task
   keyed by phase. Race two computers for one task. Expect one lease, one
   document and one increment. Replay the winning request, simulate transaction
   retries and reject ID reuse for another job. Neither duplicate nor replace a
   record. A failed transaction launches nothing and leaves both counters and
   leases unchanged. Exercise all excluded paths above and assert zero writes
   to history.
2. **Snapshot.** Assert immutable `project, taskId, runId, computer, agent,
   vendor, model, effort, allowance, phaseBefore, role, workflow, steps, kind,
   trigger` against dispatch inputs after changing settings and task state.
   Capture resolved overrides including Antigravity's second allowance and
   vendor. Use `default` for an implicit CLI model or effort and null for
   unavailable values. Exercise all five `jobKindOf` results (work, rework,
   review, triage, research). Explicit person launch wins, then pending review
   request, then handoff, then automatic loop. Store respectively `person`,
   `review_request`, `handoff`, `loop`, or `unknown` without evidence.
   Consume the queued cause on lease. Verify work, review and rework in the
   same task phase count 1, 2, 3, another phase starts at 1 and returning
   after pruning gives 4.
3. **Clock.** Stamp task `readyAt` and cause on entry to the runnable queue
   including release, retry, review request and unblock. Clear on withdrawal
   and copy into history on lease. Capacity waits, polling and unrelated edits
   preserve the stamp. With ready at second 2, lease at 5, confirmed child
   start at 7 and exit at 18 expect `startedAt`, `endedAt` at 7 and 18,
   `waitMs=5000`, `durationMs=11000`, and state leased → running → final.
   Store UTC timestamps, render ISO UTC, subtract in milliseconds. Missing
   endpoints or reversed clocks yield null for the affected interval and a
   `missing` or `clock_skew` flag. Verify a legacy task, equal timestamps
   (zero), a blocked interval and a launch failure (no start or intervals).

## What happened?

4. **Early release.** Validate broker `HUB_RUN_ID` against project, task,
   agent and current `task.run.id`. In the task transaction record the
   accepted action and resulting `phaseAfter` before clearing the lease.
   Test setPhase, gateMove (review queued even if phase unchanged), review,
   done, CI hold and handoff. Record backward moves and cancellation
   in phaseAfter, but count a completion only once per committed move to
   a later workflow step or to done. Test review → dev and dev → cancelled
   for zero completions. A gate submission or hold alone completes nothing.
   An accepted stageReview saves the verdict and review run ID atomically
   with pendingReviewPost. Staging alone leaves the phase unchanged.
   Without a transition keep
   the starting phase when known. Reject mismatched attribution and ignore
   rolled-back actions. Start B before A exits, then deliver A's exit twice.
   Finalize A by its own ID once, preserving its action and phase. Assert B,
   its lease and its counters are untouched. Also race exit with the task
   transaction and verify committed actions survive either delivery order
   (join stored exit evidence with lease disposition before sealing).
5. **Terminal cases.** Preserve numeric child `exitCode` including zero,
   standard `signal` and explicit timeout evidence from the supervisor,
   null where absent. Run one fixture per row below and adjacent conflicting
   pairs. First matching row supplies `outcome` and the only permitted
   `reason` text. Keep independent process evidence even on progress.

   | Evidence | Outcome | Reason |
   | --- | --- | --- |
   | Accepted review verdict | review_pass / review_changes / review_fail | Review passed / Changes requested / Review failed |
   | Advanced, done or submitted to the review gate | advanced | Work submitted |
   | Explicit handoff | handoff | Work handed off |
   | Leased review dropped or requeued before spawn | noop | Review dropped / Review requeued |
   | Launch rejected after lease, no child | launch_failed | Launch failed |
   | Confirmed usage pause or final vendor limit diagnostic | usage_limit | Usage limit reached |
   | Final CLI permission refusal | permission_blocked | Permission denied |
   | Supervisor deadline expired | timeout | Time limit reached |
   | Explicit kill or SIGTERM/SIGKILL | killed | Process killed |
   | Other signal or nonzero exit | crashed | Process failed |
   | Zero exit with no recorded action | noop | No task progress |
   | Insufficient evidence | unknown | Outcome unknown |

   Exercise dropQueuedReview and requeueReviewForCommit with and without
   a lease. Without one create nothing. With one finalize in the release
   transaction at release time, with null start, wait, duration and exit
   code. Verify no open record, no launch failure and no duplicate on retry.
   For each staged verdict test deferred posting and transient post failure
   with zero and nonzero exits. Expect the matching review outcome in both.

6. **Safe output.** Inspect locally only the final CLI diagnostic within
   the existing 4096-byte tail. Match existing vendor limit patterns and
   Claude “5-hour limit reached” or “You've hit your 5-hour limit”,
   case-insensitively, and Antigravity headless “permission auto-denied”
   or “permission denied” diagnostics. Ignore quoted task content, earlier
   discussion, GitHub and Firestore quota errors. Store `resetAt` only for
   a validated vendor reset from the message or matching usage window,
   never a fallback hold. Test valid, missing and malformed resets. Inject
   secrets, ANSI escapes, newlines, URLs with credentials and unmatched
   prose. Assert only table literals survive, with guard.js as a final
   check (drop rejected values). Inspect writes, errors and report output
   for leaks. No transcript, raw diagnostic, log path, prompt or environment
   enters history. Compare scheduling and pause decisions with recording off.
7. **Lost worker.** On maintenance, check at most 50 overdue open records
   by `checkAt` ascending, initially lease expiry. Defer live or renewed
   workers to the next expiry, or five minutes when uncertain. Include
   released leases. On confirmed loss or expired lease without liveness
   evidence, transactionally recheck and finalize once with available
   evidence, `reconciled=true`, `finalizedAt` now and unknown exit time
   and duration if unobserved. Race two sweepers and a stale callback.
   Never reopen a final record or recreate a deleted one. Simulate failed
   exit persistence, expect “Run history update failed” and recovery by
   maintenance without repeating the job or undoing task progress.
8. **Revision attribution.** Record verified job commits (full SHAs in
   order, first 100 plus truncation flag), head SHA and sanitized GitHub PR
   identity (owner/repo/number). Unknown commit list is null, verified no
   change is empty. Bind CI (pass/fail/cancelled) to the recorded PR and
   head, and the first accepted next review (review run ID, reviewer,
   verdict, passed boolean) to the submitted writer run and revision.
   For work without Git require an explicit submission run reference.
   Only pass sets true. Missing evidence stays null. Test late arrivals
   before and after finalization, duplicate notifications, two revisions,
   unrelated commits, pending CI and re-review after changes. Fill absent
   effect fields once by validated ID, never infer from current task head
   or replace the first result. Carry the original review run ID, writer
   submission ID and revision through posting retries. Only on successful
   completePendingReview attach the writer link and any resulting forward
   completion to the original review as delayed effects. Keep phaseAfter
   frozen at release and count the completion once even if posting was
   immediate. Test deferred completion after exit by a different worker,
   duplicate completion and stale revision rejection. Expect one linked
   pair and no extra run for posting, no link or completion for stale work.
   No other final fields may change.

## What did it cost?

9. **Passive capture.** Reuse dispatch's pre-launch hub usage reading and
   any existing exit reading. If absent, permit one existing passive
   `readAllUsage` per missing side with `only: [agent]` and a two-second
   deadline. Skip unsupported or disallowed reads. Never delay a required
   limit stop. Save `before` and `after` with source timestamps, allowance,
   window ID, reset time and percent used (0–100) for each available window.
   Accept only nonnegative integer input/output/total token counters explicitly
   reported by existing native CLI metadata. Test zero, malformed counters,
   unavailable readers and timeout. Expect null for missing values and normal
   completion. Spy on invocations to prove no new flags, AI calls, credential
   reads, probes, retries, billing or changes to vendor restrictions.
10. **Comparable windows.** For each agent, allowance and window separately,
    20% → 23% costs 3 percentage points. Flag and exclude missing or
    incompatible samples, samples over five minutes from their respective
    start/end or on the wrong side, changed or crossed resets, decreases,
    and overlapping jobs sharing that allowance across computers or projects.
    Track overlap at capture across the sample interval, independent of report
    filters. Unknown comparability also excludes the delta. Test each cause
    and a valid zero alongside a reset weekly window. Retain readings and
    show exclusion counts by cause. Never combine windows or infer dollars.

## What can a person query?

11. **One contract.** Compare `hub report runs [--project NAME] [--from DATE]
    [--to DATE] [--history] [--json]` with `hub_report_runs` (folder,
    project, from, to, history). Resolve one authorized project from the
    explicit name or folder. Require an existing projects/{name} document.
    For a brokered job require the resolved name to match the project
    bound to its run by the hub. Fail closed if that binding is absent.
    A caller-supplied HUB_PROJECT cannot widen it. Test a job for A
    requesting existing B by flag and MCP folder, including a spoofed
    environment, and a missing project document. Expect “Project unavailable”
    and zero jobRuns reads. Verify A succeeds. Use UTC calendar dates YYYY-MM-DD, inclusive
    from and exclusive to by leasedAt. Default to tomorrow UTC and seven
    days preceding to. Allow 1–31 days ending no later than tomorrow.
    Assert identical structured results (CLI JSON and MCP) and equivalent
    human totals. Return project, bounds, scanned count, truncated, open
    count, final count and metrics below. History adds safe record fields
    from cases 1–10 in query order. Empty data returns zero counts, null
    ratios and “No runs in this range”. Test midnight endpoints, leap dates,
    invalid dates, reversed and excessive ranges, future dates, missing
    project and unauthorized project. Fail before querying with respectively
    “Use YYYY-MM-DD dates”, “Choose 1 to 31 days through today” for range
    errors, or “Project unavailable” for either project error. On read
    failure return “Run history unavailable”. CLI errors exit nonzero and
    MCP errors set isError. Never fall back to all projects.
12. **Bounded reads.** Query project equality and leasedAt descending,
    breaking ties by document ID descending. Fetch at most 501 documents,
    calculate over newest 500, set truncated and display “Showing newest
    500 runs only” when the extra row exists. Verify 500/501 boundary,
    ties, isolation, no joins or per-row reads. Provide composite index
    (project ASC, leasedAt DESC, implicit name DESC). Use single-field
    checkAt and finalizedAt indexes for maintenance, omitting checkAt on
    final records and finalizedAt on open ones. Verify queries against
    index configuration and ensure no full scan.
13. **Totals.** Group final runs by agent and kind, with agent subtotals.
    Success = advanced or any recorded verdict (the reviewer did the job).
    Waste = launch_failed, permission_blocked, usage_limit, timeout, killed,
    crashed or noop. Show handoffs and unknowns separately. Divide each
    count by all finals in group. Show usage_limit counts by agent and
    allowance with known resets and missing count. Count first review passes
    per writer/reviewer pair over linked verdicts on selected writer runs.
    Show unreviewed submissions separately. For every metric show numerator,
    denominator and missing coverage, null when denominator is zero.
    Test 76 final attempts for one task in one hour by one writer in dev,
    70 permission blocks, 4 limits, one handoff and one advancement.
    Expect 74/76 wasted, 1/76 successful, four limits and one burst of 76.
    Add a changes review and an open job on another task. Expect reviewer
    success 1/1, pair pass 0/1 and one open job excluded from final rates.
14. **Phase and burst calculations.** Group finals by phaseBefore. Sum
    known duration and queue milliseconds separately and show mean per
    observed interval. Divide summed eligible usage points including retries
    separately for each agent/allowance/window by the same phase-wide
    count of case 4 completions across all selected finals for that phase,
    regardless of agent or usage availability. Include delayed effects
    from case 8 by original lease date. Label as a range estimate, show eligible run count,
    and return null without eligible samples or completions. Test two
    attempts lasting 10 and 20 seconds, waits 2 and 4 seconds, deltas 1 and
    3 points and one completion. Expect means 15 and 3 seconds and 4 points
    per completion. Remove completion and test missing times.
    Test a spec writer spending 3 points on gateMove and a different
    vendor spending 1 point on review_pass advancing spec to design.
    Expect one spec completion and separate estimates of 3/1 and 1/1.
    Before approval both estimates are null. Repeat with deferred posting.
    Verify backward and cancelled moves alone yield null estimates.

    For each task scan all selected leases oldest first.
    Start a burst at the earliest
    lease with at least five attempts including itself within [start,start+1h).
    Emit task, first/last time and count, resume after that window. Test
    four, exactly five, an attempt exactly at one hour and two disjoint bursts.

## Controls and expiry

15. **Shared settings.** Register `runs.retentionDays` (integer 1–365,
    default 30), `runs.captureUsage`, `runs.captureTokens` and
    `runs.captureReason` (booleans default true) in SETTINGS_SCHEMA with
    shared scope and authorization: `person` for all four. Round-trip set
    and unset as the person. For each key reject both operations via MCP,
    brokered jobs, --agent or HUB_AGENT with the existing person-only
    config error and verify unchanged stored values.
    Reject invalid values with “Retention must be 1 to 365 whole days” or
    “Expected true or false”. Test both bounds, fractions, strings and
    unauthorized writes. Snapshot capture flags at lease. Disabled fields
    stay null, with no extra collection for them. Prior data and normal
    limit handling remain intact. Expose these schema controls and case 11
    history/report on AH-0171's settings page when available. Until then
    contract-test schema discovery and history with a stub consumer. On
    integration verify editing, reload, access denial and matching totals
    on that page. Do not build a separate UI or require AH-0171 to ship first.
16. **Prune.** Once per UTC hour across workers on maintenance, claim a
    shared slot and delete at most 100 oldest final records with finalizedAt
    strictly before now minus the current retention in 24-hour days. Use
    a bounded ascending query and atomic batch. Test concurrent workers,
    101 expired records, exact cutoff, one millisecond older, active records,
    changed retention and next-hour continuation. On batch failure report
    “Run history cleanup failed”, leave records intact and retry next slot.
    Verify task counters, leases, local logs and unexpired history survive.
