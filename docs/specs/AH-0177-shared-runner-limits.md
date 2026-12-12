# AH-0177 · Shared runner limits

[Approved plan](../plans/AH-0177-shared-runner-limits.md) · #197

One Firestore database has one budget per AI across all projects, computers and worktrees. Runner identity never creates another allowance. Keep existing vendor, sign-in, review independence, local writer, pause, loop and cloud restrictions. No new vendor calls, credentials, raw CLI output or prompts enter shared accounting.

## Settings and rollout

Use the shared settings registry and its validation, authorization and audit conventions. Require an explicit shared dispatch document and allowedRunners list. Apply defaults only to omitted optional fields in a valid document.

| Field within shared policy | Default and validation |
| --- | --- |
| allowedRunners | Required array of distinct, exact, nonempty installation IDs without surrounding whitespace. Empty disables launches. No wildcards. |
| agents.<ai>.maxParallel | 1 per registered runnable AI. Reuse AH-0164's integer 1 or 2 validator. |
| reviewOnlyAtPercent, removeAtPercent | 80 and 90. Allow agents.<ai> overrides per field. Validate each resolved pair as finite numbers with 0 ≤ review < removal ≤ 100. |
| routing.reservePercent | Per AI, 0 except Claude 30. Accept 0 through 100. Reject Claude below 30. |
| heartbeatSeconds, staleSeconds | 60 and 180. Stale must exceed heartbeat. |
| renewSeconds, leaseSeconds, shutdownSeconds | 20, 90 and 30. Require twice the renewal interval below lease duration. |

Timing fields are positive safe integers in seconds with safe millisecond conversions. Reject unknown policy keys, unknown AIs, wrong types and invalid combinations before writing. Return `Invalid shared dispatch setting <path>` for the first invalid field. Leave the last good document intact. Invalid stored policy blocks all new launches. Local AH-0164 caps apply to local occupancy, shared caps to total occupancy. Local maxJobs remains machine-wide. Neither local settings nor explicit assignments can relax shared constraints.

Compare resolved policies including unset and batch edits. Require a person at a local interactive terminal for bootstrap, repair of invalid policy, adding or replacing any allowed ID, increasing any cap or threshold, reducing a reserve, or changing timing in a way that can weaken protection (longer stale or lease intervals, shorter shutdown grace, or any heartbeat or renewal cadence change). Reject the entire such write through MCP, with --agent or HUB_AGENT, inside jobs or without a local TTY. Return `Shared dispatch change requires a local interactive person` and the equivalent config command. Pure restrictions (including revocation, shorter stale or lease intervals and longer shutdown grace) follow ordinary settings permissions. Timing changes never shorten an outstanding grant.

For an approved rollout, disable all old entry points, drain and verify zero live jobs, upgrade every launcher while paused, then seed only the existing approved installation ID. Verify tick registration, status and a controlled admission on that runner. Keep the second runner disabled pending verification and approval. For rollback pause and drain before removing the guard. Never run mixed dispatchers. Document these steps, defaults, overrides and diagnostics in settings docs, README and CLI help.

## Admission and lifecycle

1. Generate a stable random installation ID once in local Hub state. Reuse it across restarts and projects. Display hostname separately. Daemon and tick publish ID, hostname and server heartbeat time before dispatch, refreshing at heartbeatSeconds while serving. Registration grants no permission. Interactive launches require a current heartbeat too. Missing or age ≥ staleSeconds is stale. Use Firestore time for shared comparisons.
2. Route tick, CLI and MCP dispatch, immediate ask, exit retries and each managed child through the same guard. Under AH-0164's local lock check local eligibility and reserve locally. In takeRun read current policy, registry, task, shared usage and AI occupancy in one Firestore transaction. Recheck eligibility, task availability, holds and capacity on every retry. Commit task lease, matching ask binding when applicable and AI slot together with one unique runId. Store AI, runner ID, project, task, state, reserved time, projected cost, expiresAt, shutdownAt (expiry plus granted shutdown duration) and enforced (true only with verified independent termination enforcement covering that deadline). Refresh all three timing and enforcement fields atomically on renewal. In the same transaction require an absent task.activeSlot and set it to {runId, runnerId, agent}. Preserve it across END_RUN even when task.run clears. Only transactional release of the matching slot removes it. Serialize contenders on the same AI document. Never spawn in a transaction callback.
3. On denial undo only the matching tentative local reservation. Preserve queued ask intent. On uncertain commit reconcile by ID before proceeding. Require a confirmed transaction matching task and slot, current eligibility and unexpired lease immediately before authorizing spawn. Revocation before authorization cancels the start. Never spawn twice on retry. Count reserved, launching, running and stopping slots. Keep counting after phase changes, handoff or task completion. Prevent a second launch for an occupied task even across AIs.
4. Renew active slots by matching ID every renewSeconds through process exit, independently of task advancement. Bind expiry to last confirmed grant plus leaseSeconds. Freeze grant timing for that grant. Lower caps and new usage restrictions block further admissions while existing jobs finish. Revocation or stale heartbeat denies renewal. On explicit ownership loss stop immediately. On communication loss begin shutdown by last confirmed expiry. Use a conservative local monotonic timer accounting for request latency. Terminate the entire tree and force termination by expiry plus shutdownSeconds.
5. Release on confirmed pre-spawn failure or verified tree exit using AH-0164 process identity checks. Preserve ordinary retry and ask handling. Unknown launch outcomes retain capacity. Recovery requires verified exit or reaching the stored shutdown deadline with independent enforcement guaranteed even if the supervisor dies. Without that guarantee retain the slot pending proof of exit. Never reclaim a known live tree. A delayed launcher must reject expired authority. Reap and release transactionally by runId, clearing only matching ownership. Late renewals, callbacks and duplicate cleanup cannot resurrect or release another run.

## Usage and reporting

Share normalized native observations by AI, source runner and quota window with observation and reset times. Ignore out-of-order observations from a source. Use AH-0163 freshness and AH-0159 estimates as each becomes available. Until then use src/usage.js normalizeUsage (stale at age ≥ USAGE_TTL_MS) and zero percentage points per job respectively. For each required current window take the highest fresh used percentage across sources, add outstanding slot estimates and the candidate estimate in percentage points. Apply the strictest window. Missing fresh coverage blocks admission. Claude also requires fresh coverage after reset. Never carry a reading into a new window.

At or above the lowest of removal, legacy maxUsedPercent and 100 minus reserve, block all work. Otherwise at or above reviewOnlyAtPercent admit only eligible reviews. Apply stricter local limits too. Persist explicit holds before freeing capacity. Known holds last until the latest applicable reset, then reassess usage. Unknown holds require a later complete fresh hub usage reading below every effective removal boundary. Check-in, hub back and stale samples cannot clear them.

Append sharedDispatch to status and run JSON with runners (id, hostname, lastSeen, stale, allowed), slots (agent, runnerId, project, task, state, expiresAt, shutdownAt) and waits (project, task, agent, reason). Use UTC ISO timestamps. Show equivalent text including each owner and task. Use null for unavailable collections. Status is read-only. Use the first applicable shared reason below in both commands and queued ask launch.reason where the task could be saved. Preserve existing local reasons and database errors on failed task creation.

- `Shared dispatch unavailable: cannot reach Firestore`
- `Shared dispatch settings missing` or the validation error above
- `Runner <id> not allowed`
- `Runner <id> heartbeat stale: run hub tick`
- `<ai> usage hold until <reset>` or `<ai> usage hold: refresh with hub usage`
- `<ai> usage missing or stale: run hub usage`
- `<ai> unavailable at <limit>% used` or `<ai> review only at <limit>% used`
- `waiting on <ai> at maxParallel capacity (<active>/<cap>)` followed by each `<runnerId>/<task>`
- `<task> already reserved by <runnerId>`

## Acceptance checks

Run unit and Firestore emulator suites in CI. Use independent clients A and B, two projects, fake native process trees, a controlled clock and barriers around transaction reads and spawn. Assert committed records and actual spawn counts.

| Check | Exercise and expected result |
| --- | --- |
| Settings | Round-trip defaults, partial overrides and both caps. Table-test every invalid type, bound, name, duplicate, wildcard, timing relation and inherited threshold conflict. Assert exact path error, unchanged storage and audit on successful writes. Inject bad storage, absent document, empty list and offline reads. All deny without spawn. |
| Authorization | For each protected edit above, including unset and mixed batches, allow a local interactive person and deny each prohibited context with the stated error, suggested command and unchanged policy. Verify ordinary automation can revoke, lower caps and tighten thresholds. |
| Rollout | Rehearse the documented sequence and rollback with fake runners. Verify help and both docs agree, A alone can launch, B stays blocked. Restart A, rename host and register B with the same hostname. IDs remain distinct and stable. |
| Entry points | Parameterize every path in step 2 over unlisted, missing heartbeat, just fresh, exactly stale, revoked between selection and authorization, paused, local cap, maxJobs and existing eligibility failures. Only eligible cases start. Check ask persistence, tick-before-selection and daemon refresh. |
| Contention | Race different projects at cap one and at two with one occupied. Exactly one new spawn and matching lease/slot. Race the same task across AIs with free capacity. One winner. Different AIs on different tasks proceed independently. Force retry, lost acknowledgement and policy or hold changes during admission. Assert no duplicate or unauthorized spawn, leaked local reservation or lost grant. |
| Layering | Local 2 and shared 1 admit one total. Local 1 and shared 2 admit one each on A and B. Repeat allowlist, cap and usage denials for assigned and returnedTo tasks. |
| Task ownership | Advance to a different AI review and separately hand off with a live tree. Verify task.run clears but activeSlot persists. B using another AI gets `<task> already reserved by <runnerId>` until verified tree exit clears the reference. Then B starts once. |
| Lifecycle | Exercise every counted state, confirmed failure, uncertain publication, early task completion, cap reduction and normal exit. Verify renewals beyond initial expiry, no premature reuse, and one release after final descendant exit. |
| Recovery | Drop heartbeat with live child, partition Firestore, kill supervisor and simulate revoked renewal. Change leaseSeconds and shutdownSeconds mid-grant. Check stored expiry and shutdownAt remain fixed until renewal, and B sees enforced false without independent protection. Verify shutdown timing, no early reuse just before deadline, recovery at enforced deadline or earlier verified exit, continued blocking for live or unverifiable unprotected trees. Replace slot and deliver old spawn, renewal and cleanup twice. Replacement survives unchanged. |
| Usage | With zero cost test 79, 80, 89, 90 for work and review and 69, 70 for Claude. Repeat crossing each boundary by projected cost, including concurrent reservations. Vary overrides, stricter legacy limits, conflicting sources, reordered samples, incomplete coverage and window rollover. Assert strictest decision on both machines and no termination of admitted jobs. |
| Usage fallbacks | Without either dependency, check zero projected cost and freshness just before and at USAGE_TTL_MS. After Claude resets, block absent and stale observations, admit fresh 69% and deny fresh 70% with zero cost. |
| Holds | Detect a limit on A while B retries. Check hold precedes release. Try manual return, check-in, earlier reset and latest reset. For unknown reset try old, incomplete, stale, at-limit then fresh complete below-limit readings. Only qualifying evidence clears the hold. |
| Output | Snapshot text and JSON for every listed reason, multiple owners, healthy empty state and unavailable data. Compare ask and run reasons, check status makes no writes and verify shared records and output contain no secrets or raw CLI data. |
