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

**Project field:** `reviewers: { phase: agent }` (exists, AH-0005).

**Local, per computer** (`~/.agent-hub/config.json`, which holds the hub's other local settings):
- `projectFolders: { project: folder }`, saved whenever a command runs with the folder's project worked out from it (`--project` from somewhere else doesn't count).
- `maxJobs`: default 2.
- `devRunner`: default `codex`.

## Who gets a task: `nextJob(tasks, ctx)` in a new `src/dispatch.js`

A pure function, so it's unit tested without a database.
- **Input:** the open tasks, `out` (who's out of usage), `order` (the fallback order, defaulting to claude, codex, antigravity, grok, muse), `reviewers`, `canRun(agent)`, `running` (the live leases on this computer), `maxJobs`, `devRunner`, and `now`.
- **Output:** `{ task, agent, kind }` or null.

The rules, in order:
1. If running jobs number `maxJobs` or more, nothing is started.
2. A task is skipped if it has a live lease, `waitingOn` isn't empty, `runFailures.count >= 2`, a `failCount` of 3 or more, it's claimed and not stale, or it's in another project with no known folder.
3. **Reviews** (`review` is set, or the phase is `review`): the chosen reviewer for that phase if it's usable. Otherwise the first usable AI in `order`. An AI is usable if it isn't the author, isn't out, `canRun` is true, and it isn't running a job.
4. **Rework** (`returnedTo` is set): `returnedTo` if usable, otherwise as for work.
5. **Work:** the assignee if usable, then `devRunner`, then `order`. The AI in `runFailures.lastAgent` is skipped.
6. A writing job (work or rework) is skipped when a writing job is already running in the same project folder.

Tasks are taken by `compareTasks` order. Claimed tasks are left alone unless stale or claimed by an AI that's out, matching `pickNext`.

## Dispatch: `dispatch(hub, { project, now, spawnFn })` in `src/dispatch.js`

1. If `HUB_CLOUD=1`, it returns at once: no jobs on the online hub.
2. It reaps this computer's leases. A lease whose `pid` is gone, or with no `pid` after 60 seconds, is a failed run if the task hasn't moved past `run.step`. A failed run adds to `runFailures`, releases a claim held by that agent, and clears `run`.
3. It loads open tasks (all projects with a known folder, or just `project`), then `out`, `order` and the reviewers, and calls `nextJob`.
4. It takes the lease in a transaction. It re-reads the task, checks there's still no live lease and the status is unchanged, and sets `run` with `pid: null`. If that fails, it goes back to step 3, at most 3 times.
5. It writes the prompt file, starts the AI (the existing `RUNNERS`, `launch` and detached spawn), and updates `run.pid` and `run.log`. If the start fails, it clears `run` and records a failed run.
6. It repeats from step 3 until `nextJob` returns null or `maxJobs` is reached.
7. It returns the jobs started, for the calling command to print (`Started codex on the review of AH-0003 (log: ...)`).

Errors inside dispatch are caught and become notes, so the calling command always succeeds.

**Calling it:** a `dispatchAfter(ctx)` helper in `cli.js` runs after these commands: `task new`/`add`, `task phase`, `done`, `task review`, `ask`, `claim`, `start`, `handoff`, `release`, `out`, `back`, `note answer`, `github sync`, and `hook stop-failure`. Tests turn it off with `ctx.dispatch = false`, and so does `HUB_NO_DISPATCH=1`. Jobs that the hub starts get `HUB_NO_DISPATCH` unset, so their own hub commands keep the loop going. `hub run` calls dispatch and prints what it started and why other tasks were skipped.

`hub ask` creates the task with an assignee and then calls dispatch, instead of calling `startJob` itself. `--no-run` still only creates the task.

## Store changes (`src/store.js`)

- `pickNext` and `claim` refuse a task whose live `run` belongs to another agent. The lease's own agent can claim it.
- `setPhase`, `done`, `review`, `release` and `handoff` clear `run` and `runFailures`. `review()` keeps `runFailures` and clears `run`.
- `review()`:
  - A `fail` adds one to `failCount[work]`, and a `pass` clears it.
  - A pass in the `review` phase with no `--then` and no pending target moves to the next phase: `runbook`, or `deploy` if the project has `skipRunbook`.
- `pickNext` skips tasks with a non-empty `waitingOn`.
- `hub note "..." --type question --task <id>` adds the question's id to that task's `waitingOn`. `note answer` removes it from every task.
- When `failCount[phase]` reaches 3, `review()` files the user question itself. It uses the agent `hub`, is linked to the task, and asks "keep going, change the approach, or drop it?". Answering "keep going" (the answer starts with "keep going") resets `failCount[phase]`.

## Prompts (`src/delegate.js`)

- `reviewPrompt({ agent, task, dir })`: claim as reviewer, read the work, and record the verdict with `hub task review`. It includes the phase being reviewed, the task's links and last handoff, and the earlier review notes. No `hub done`, no file edits, no commits.
- `phasePrompt({ agent, task, dir, kind })`: the phase and the role, what that phase produces, and the next phase (`hub task phase <id> <next>`, or `hub done` only from `deploy`). It includes links, the last handoff and, for rework, the last review's note. It also covers committing and pushing in small steps, the business-question rule, and `hub handoff` if the job can't finish.
- `jobPrompt` stays for `hub ask` jobs.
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
4. Check `/health`'s `you` against a made-up `X-Forwarded-For` (AH-0003).
5. Record a `deployed` event with `hub task note <id> "deployed ..." --kind deployed`, then move the task on.

The deploy review checks the same things against the live service.

## Tests

- **Unit, `nextJob`:**
  - The reviewer rules: chosen reviewer, author excluded, AI out of usage, can't run here.
  - Rework to `returnedTo`, and work to assignee, then devRunner, then order.
  - The `maxJobs` cap, one job per AI, and one writer per folder.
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
