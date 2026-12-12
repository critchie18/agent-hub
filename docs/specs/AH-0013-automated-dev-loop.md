# AH-0013 spec: the automated dev loop

How the plan (`docs/plans/AH-0013-automated-dev-loop.md`) is built. Section numbers match the plan.

## Data

**Task fields** (all optional; `fromDoc` converts the dates):

| Field | Meaning |
|---|---|
| `run: { agent, kind, computer, pid, log, startedAt, step }` | The live run lease. `kind` is `work`, `rework` or `review`. `step` is the phase and whether it's a review (for example `dev:review`), so a finished job can be told apart from one that did nothing. |
| `runFailures: { count, lastAgent, at }` | Failed runs in a row. Reset when the task moves on. |
| `failCount: { <phase>: n }` | `fail` verdicts per phase. Reset when that phase passes, or when the user answers "keep going". |
| `waitingOn: [questionId]` | Open business questions linked to the task. |

**Project fields:**
- `reviewers: { phase: agent }` (exists, AH-0005).
- `skipRunbook: true`: a passed code review moves straight to `deploy`.
- `deploys: [{ task, what, by, at }]`: the latest 20 automated deploys. They live on the project document so `hub start` and `hub status` can read them without a cross-collection query or a new index.

**A live lease** (used by `nextJob`, `pickNext`, `claim` and `dispatch` alike):
- `run` is set and `run.startedAt` is less than 6 hours old (the stale-claim time).
- If `run.computer` is this computer, the lease also needs either a running `run.pid`, or no `pid` with `startedAt` less than 60 seconds old.
- A lease held by another computer is trusted until the 6 hours are up.

**Local, per computer** (`~/.agent-hub/config.json`, which holds the hub's other local settings):
- `projectFolders: { project: folder }`, saved whenever a command runs with the folder's project worked out from the folder itself. A project named by `--project` or `HUB_PROJECT` doesn't count.
- `userLastLooked`: when the user last saw `hub start` or `hub status`. Only a person's command updates it: one without `--agent`, not through MCP, and not from a job the hub started (`HUB_AGENT` unset). AI calls to `hub_status` never hide deploys from the user.
- `maxJobs`: default 2.
- `agents.<ai>.maxParallel`: integer 1 or 2, default 1. See [AH-0164](AH-0164-per-ai-parallel-cap.md).
- `devRunner`: default `codex`.

## Who gets a task: `nextJob(tasks, ctx)` in a new `src/dispatch.js`

A pure function, so it's unit tested without a database.
- **Input:** the open tasks, `out` (who's out of usage), `order` (the fallback order, defaulting to claude, codex, antigravity, grok, muse), `reviewers`, `canRun(agent)`, `running` (the shared occupancy snapshot for this computer), `maxJobs`, `devRunner`, and `now`.
- **Output:** `{ task, agent, kind }` or null.

The rules, in order:
1. Check shared capacity for ordinary jobs. Continue scanning for independent work.
2. A task is skipped if it has a live lease, `waitingOn` isn't empty, `runFailures.count >= 2`, a `failCount` of 3 or more, it's claimed and not stale, or it's in another project with no known folder.
3. **Reviews** (`review` is set, or the phase is `review`): the chosen reviewer for that phase if it's usable. Otherwise the first usable AI in `order`. An AI is usable if it isn't the author, isn't out, `canRun` is true, and it is below its configured per-AI cap.
4. **Rework** (`returnedTo` is set): `returnedTo` if usable, otherwise as for work.
5. **Work:** a pinned job waits for its assignee. Otherwise rank eligible candidates.

For unpinned jobs, the AI in `runFailures.lastAgent` is skipped, so a retry after a failed or refused run goes to a different AI.

**Which prompt:** a task with `askedBy` set (from `hub ask`; the field is added there) gets `jobPrompt` in its first work phase. Everything else gets `phasePrompt` or `reviewPrompt`.
6. A writing job (work or rework) is skipped when a writing job is already running in the same project folder.

Tasks are taken by `compareTasks` order. Claimed tasks are left alone unless stale or claimed by an AI that's out, matching `pickNext`.

## Dispatch: `dispatch(hub, { project, now, spawnFn })` in `src/dispatch.js`

1. If `HUB_CLOUD=1`, it returns at once: no jobs on the online hub.
2. It reaps this computer's leases. A lease whose `pid` is gone, or with no `pid` after 60 seconds, is a failed run if the task hasn't moved past `run.step`. A failed run adds to `runFailures`, releases a claim held by that agent, and clears `run`.
3. It always loads all open tasks, so that `running` (this computer's live leases), the job limit, the per-AI cap and one writer per folder are counted across every project. Only then does it narrow the candidates to `project`, if given, and to projects with a known folder. It loads `out`, `order` and the reviewers, and calls `nextJob`.
4. Under the per-computer dispatch lock, it writes a local reservation and takes a task lease carrying the reservation's ID. The lease transaction rechecks task state.
5. A detached Hub supervisor verifies the lease, spawns the native runner, and updates the matching lease and reservation. It releases the reservation after all tracked job processes exit. A queued ask can use its one-time grant to start with the loop off.
6. It repeats from step 3 until all remaining candidates have a reason to wait.
7. It returns the jobs started, for the calling command to print (`Started codex on the review of AH-0003 (log: ...)`).

Errors inside dispatch are caught and become notes, so the calling command always succeeds.

**Calling it:** a `dispatchAfter(ctx)` helper in `cli.js` runs after these commands: `task new`/`add`, `task phase`, `done`, `task review`, `ask`, `claim`, `start`, `handoff`, `release`, `out`, `back`, `note answer`, `github sync`, and `hook stop-failure`. Tests turn it off with `ctx.dispatch = false`, and so does `HUB_NO_DISPATCH=1`. Jobs that the hub starts get `HUB_NO_DISPATCH` unset, so their own hub commands keep the loop going. `hub run` calls dispatch and prints what it started and why other tasks were skipped.

`hub ask` creates the task with an assignee and then calls dispatch, instead of calling `startJob` itself. `--no-run` still only creates the task.

## Store changes (`src/store.js`)

- `pickNext` and `claim` refuse a task whose live `run` belongs to another agent. The lease's own agent can claim it.
- `setPhase`, `done`, `review`, `release` and `handoff` clear `run` and `runFailures`. So does `gateMove` when it sets `review`, so the author's finished lease never blocks the reviewer.
- `review()`:
  - A `fail` adds one to `failCount[work]`, and a `pass` clears it.
  - A pass in the `review` phase with no `--then` and no pending target moves to the next phase: `runbook`, or `deploy` if the project has `skipRunbook`.
- `pickNext` skips tasks with a non-empty `waitingOn`.
- `hub note "..." --type question --task <id>` adds the question's id to that task's `waitingOn`. `note answer` removes it from every task.
- When `failCount[phase]` reaches 3, `review()` files the user question itself. It uses the agent `hub`, is linked to the task, and asks "keep going, change the approach, or drop it?". The question note stores `{ task, phase }` in a `loop` field. Answering it, with `note answer` or `note edit --status answered`, removes it from `waitingOn`. If the answer starts with "keep going", it also resets `failCount[loop.phase]`. "Drop it" cancels the task, and any other answer is added to the task's history for the next run's prompt.

## Prompts (`src/delegate.js`)

- `reviewPrompt({ agent, task, dir })`: claim as reviewer, read the work, and record the verdict with `hub task review`. It includes the phase being reviewed, the task's links and last handoff, and the earlier review notes. No `hub done`, no file edits, no commits.
- `phasePrompt({ agent, task, dir, kind })`: the phase and the role, what that phase produces, and the next phase (`hub task phase <id> <next>`, or `hub done` only from `deploy`). It includes links, the last handoff and, for rework, the last review's note. It also covers committing and pushing in small steps, the business-question rule, and `hub handoff` if the job can't finish.
- `jobPrompt` stays for `hub ask` jobs.
- `RUNNERS.antigravity` drops `--mode auto`, which doesn't work on Windows 10 and falls back to the default mode anyway. Unattended, Antigravity relies on its settings' allow rules: `mcp(agent-hub/*)`, plus `read_file` for the project folder, both approved by the user.
- `startJob` writes the exact command it ran (program and arguments, with the prompt shown as its file) as the first line of the job's log.
- Every prompt is written to the runs folder. The command line carries a one-line instruction pointing at that file, which also fixes AH-0012.
- The business-question rule is added to `protocol.js` and the skill too: product scope, priorities, money, plans, accounts, anything other people see or use (except deploys), legal and privacy go to the user as `--type question`. Everything else is decided through the process. Never wait for an answer.

## The user's view (`src/cli.js`)

- `hub start`, `hub status` and the session-start hook show three things:
  - Open questions for the user, with how to answer them.
  - Deploys since the user last looked. Each is a `deployed` event; `hub status` records when the user last looked.
  - Tasks the loop has stopped on, with why.
- `hub run` shows what started, and why each open task was skipped.

## Deploys

The deploy phase prompt for a project comes from the project's runbook link (`hub task link <id> runbook <path>`), or from `docs/runbooks/deploy.md` in the repository. For agent-hub that runbook says:
1. Check that CI is green for the commit on main (`gh run list --commit`).
2. Run `hub online update`.
3. Check `/health` for the new version.
4. From two distinct public source addresses, request `/health` on the direct `run.app` endpoint both without a forwarding header and with `X-Forwarded-For: 192.0.2.123`. For all four responses, verify that `you` equals the independently verified public address of the respective caller (AH-0014).
5. Record the deploy with `hub deployed <id> "what went live"`, then move the task on. This is a new command, also available as the MCP tool `hub_deployed`. It adds a `deployed` event to the task's history and an entry to the project's `deploys` list.

The deploy review checks the same things against the live service.

## Tests

- **Unit, `nextJob`:**
  - The reviewer rules: chosen reviewer, author excluded, AI out of usage, can't run here.
  - Rework to `returnedTo`, and work to assignee, then devRunner, then order.
  - The `maxJobs` cap, the per-AI cap, and one writer per folder.
  - Skips for a live lease, an open question, the fail cap and failed runs.
  - `HUB_CLOUD` returns nothing.
- **Unit, prompts:** the review prompt has no `hub done` and no commit step; the phase prompt names the next phase; the command line stays under 1,000 characters for 8,000 characters of details.
- **Firestore:**
  - Two dispatches at once start one job (with a fake spawn).
  - A stale lease (dead pid) counts as a failed run and the claim is released.
  - `claim` refuses another agent's lease.
  - `fail` three times files the question and stops dispatch; answering "keep going" resumes it.
  - A pass in the review phase moves to runbook.
  - A question linked to a task pauses it until it's answered.
- **CLI:** `task review ... fail` prints that the author's rework started (fake spawn), and `hub ask` goes through dispatch.

## AH-0161 scheduling and queue output

`hub ask muse "Compare options" --kind research` pins a planning job. Explicit triage and research tasks use the research workflow by default. A title alone grants no special eligibility. All selectors respect `agents.<ai>.kinds`. Pins wait through usage, sign-in and capacity limits. Unpinned rework can move to another eligible AI. Reviews still require independence.

`agents.muse.laneSlots` defaults to one per computer. Zero restores shared scheduling. Only explicit triage and research work in triage or planning may use an independent slot. The AI cap and owner reserve still apply. While AH-0165 and protected execution are unavailable, the lane waits before acquiring a lease. Review remains required without verified evidence even with `review.closeReadOnlyFindings` enabled.

Dispatch returns `skipped` in queue order. Run, tick, daemon, post-command output and status show waits alongside starts, for example `AH-0160 waits — shared slots full`. Status simulates capacity without launching work. See the [precedence and verification rules](../specs/AH-0161-muse-dispatch.md).
