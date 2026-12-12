# AH-0161 — Muse scheduling and queue explanations

[Plan](../plans/AH-0161-muse-dispatch.md) · Acceptance criteria for development

Use fake runners, leases, usage windows and a fixed clock. Each row pairs a contract with its acceptance test. Use the Firestore emulator for persistence and competing dispatchers. Never launch a paid session in tests.

## Eligibility and assignment

| ID | Behavior | Check |
| --- | --- | --- |
| E1 | CLI task creation and ask, plus MCP task creation and ask, accept and persist explicit kind `research` or `triage`. Default these requests to planning when no phase is given. Preserve explicit phases and existing unrelated kinds. | For each interface submit both kinds with neutral titles, read back kind and phase, then repeat with dev for an eligible builder and with a docs task. Inspect both MCP schemas. |
| E2 | Apply local `agents.<ai>.kinds` before selection. Muse defaults to triage and research. In this project those are also its upper bound. Allow triage work in triage and triage or research work in planning. Review and ordinary rework cannot gain eligibility from a label. | Narrow Muse to research and verify triage is excluded. With permissive fixture config try planning work, spec, design, dev, test, review, ordinary rework, runbook and deploy, including a dev task titled “research” with kind research. Muse never gets one. |
| E3 | Enforce E2 for start, claim, ask, explicit assignment, reviewer direction and verdicts, dispatch, devRunner, fallback order, preferred and ranked reviewers, and headroom, fixed and order builder selection. Direct refusals return an error with the effective kind restriction and handoff instruction. | Put Muse first, highest in headroom, then alone in each selector. Expect another eligible AI or a wait. Direct attempts fail before creation, claim, launch or review mutation. Default review refusal reads “muse takes only triage and research jobs (agents.muse.kinds), not review. Hand off to an eligible AI.” Substitute effective kinds and requested job kind for other refusals. |
| E4 | A user assignment pins the requested job. A blocked assignee waits without fallback or reassignment. A prohibited assignment already in storage waits with E3’s refusal. Preserve independent review and AH-0159 rerouting of returned work without a user pin. | With an idle alternative, exercise busy, offline, usage-blocked and prohibited pins. Inspect unchanged assignment and zero launches. Restore availability and start the pinned AI once. Compare returned work with and without a pin and exclude the author from review. |
| E5 | Reuse AH-0159 usage policy, including configured overrides. No new Muse reserve or live config edits. | With no legacy reserve, 69% and just below 80% permit Muse research. At 80% through just below 90% only reviews qualify, so Muse waits. At 90% exclude even an eligible reviewer. Reset the window and verify resume. Repeat at custom thresholds and with a fixture 40% reserve blocking 69%. |

## Capacity and findings

| ID | Behavior | Check |
| --- | --- | --- |
| L1 | Use local integer `agents.muse.laneSlots` (default 1 per computer, 0 disables separate capacity and uses ordinary scheduling). Reject negative or fractional values with “agents.muse.laneSlots must be a non-negative integer.” Only explicit stored triage or research kinds with matching eligible work qualify. Title inference alone grants no exception. | Recreate AH-0160 with a same-folder writer and full maxJobs. At 69% start each explicit kind separately. Repeat with title alone, lane disabled and invalid values. Verify normal locks or validation errors respectively. |
| L2 | Lane jobs consume neither shared slots nor the writer lock. Enforce lane capacity and AH-0164 maxParallel together across projects on one computer. Keep all ordinary readiness, approval, sign-in and usage checks. | Start Muse first and fill shared slots including a same-folder writer. Race two dispatchers for one lane slot and assert one start. Raise lane capacity to two with maxParallel one and still admit only one. Check independent computers, release after exit or failed launch, and no start for paused, dependency-blocked or approval-blocked jobs. |
| L3 | Before launch enforce read-only shared access or use a separate worktree isolated from the writer. Fail closed on isolation failure. Retain local signed-in `muse exec`, explicit contributor mode and subscription stop conditions. | Try a write against a checkout containing dirty files. Assert writer files, index and branch unchanged. Force isolation failure and assert no launch or leaked lease. Inspect fake command for `--contributor-mode` and simulate usage exhaustion with no paid retry. |
| L4 | Register boolean `review.closeReadOnlyFindings` in src/settings.js with rationale n-5gd6r. Default true for verified report-only Muse jobs meeting L1’s explicit kind and phase conditions. False retains normal review. Only the hub may append the report and record completion. No other task creation or field changes, code or config edits qualify. | With gates on, complete both kinds and assert report, done and no review request. Repeat with false, missing proof of isolation, inferred kind, task creation or edits, code changes including isolated diffs, and config edits. Require normal review in each case. Check registry type, default and rationale. |
| L5 | Determine changes from enforced permissions and observed effects. A runner’s assertion alone is insufficient. Route recommendations requiring task changes through review before applying them. Never bypass CI, code review or deploy approval. | Submit a claimed clean report with a proposed task update, then one with a code or deploy follow-up. Assert no automatic application, closure, merge or deploy and preserve required gates. |

## Queue output

**Q1.** For each pass return one `{task, reason}` in `skipped` per ready candidate left unstarted, in queue order. Use the first blocking check below. Include tasks beyond capacity. Drop stale reasons for jobs started later in the pass. Print `<task> waits — <reason>` in run, loop and status even alongside starts. An empty queue has no wait lines. “Nothing new to start.” may accompany waits only when zero jobs start.

**Check Q1.** Mix two starts, a retried success, a non-ready task and multiple waits beyond the last slot. Compare ordered IDs and exact lines across all three surfaces with identical initial snapshots. Repeat with zero starts and an empty queue. Assert no duplicate or stale waits.

| Order | Reason template | Check with a ready task |
| --- | --- | --- |
| 1 | E3 refusal, or `<ai> usage blocked (<policy reason>)`, `<ai> unavailable (<cause>)` | Exercise each E4 pin and E5 boundary. Combine blocked usage with a full queue and verify usage wins. |
| 2 | `<ai> lane full`, `<ai> busy`, `shared slots full`, `folder locked by <task>` | Exercise L1–L2, then isolate each limit including a writer with spare shared capacity. Clear one limit at a time and verify the next reason. |
| 3 | `no eligible runner` or `no eligible reviewer` | Remove all eligible candidates separately for work and review, including self-review as the sole option. |
| 4 | `isolation unavailable`, `lease unavailable`, `launch failed (<cause>)` | Fail each operation separately. Assert one wait, no false start, sanitized cause without credentials or raw logs, and successful retry after recovery. |

**Q2.** Status uses the same selection checks and simulates capacity in queue order without claiming, leasing, spawning or writing. Show a recorded runtime failure while it remains the latest result for that pending job. Clear it on successful retry or job replacement.

**Check Q2.** Compare status before dispatch against deterministic waits and after each injected runtime failure against the recorded reason. Spy on side effects, repeat status twice and verify unchanged state. Retry successfully and change phase in separate fixtures to check expiry.

**Documentation and verification.** Check AH-0013 plan and spec and captured `hub help` against E1–E5, L1–L5 and Q1–Q2, including an explicit research example and wait output. Run `npm test`, `npm run test:emulator` and PR CI for implementation acceptance.
