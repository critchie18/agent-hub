# AH-0013: Automate the dev loop

**Goal.** The hub runs development by itself. When a task changes state, the hub starts the right AI on the next step: a review, rework after a review, or the next phase's work. The user is asked only business questions.

**Decisions already made by the user** (hub notes n-6ay7c, n-b7d45):
- Every phase's work is reviewed by a different AI. Antigravity reviews planning and spec.
- The user must approve each deploy.
- By default at most **two** shared AI jobs run at the same time on this computer.

## 1. What triggers a job

One function, `dispatch(project)`, runs after every command that changes a task or who can work: `task new`/`add`, `task phase`, `done`, `task review`, `ask`, `claim`/`start`, `handoff`, `release`, `out`, `back`, `note answer`, the `stop-failure` hook, and the GitHub sync. It's also available as `hub run` for a manual nudge. `hub ask` no longer starts its AI directly; it goes through dispatch, so the same limits apply. Dispatch runs after the database write, never inside a transaction, and it never fails the command that called it; problems are printed as notes.

It does nothing on the online hub (Cloud Run has no AI tools; `canRun` already says no).

**Where jobs run.** Each computer keeps a local map of project → folder, filled in whenever a hub command runs inside a project's folder. Dispatch only starts jobs for projects whose folder it knows on this computer. If it doesn't know, it skips and `hub status` says so. It never guesses a folder.

## 2. Who gets each state

For each open, unclaimed task in the project, in priority order:

| Task state | Who is started |
|---|---|
| Waiting for review (`review` set, or phase `review`) | The phase's chosen reviewer (`hub task reviewers`). Otherwise the first AI in the fallback order that didn't do the work, isn't out of usage, and can run here. |
| Sent back after `changes`/`fail` | `returnedTo` (the author), if it can run; otherwise the next AI in the fallback order. |
| Work to do in a phase | The assignee if there is one, otherwise the first available AI in the fallback order. |
| Waiting on the user (open business question) | Nobody. |

"Available" means: not out of usage, installed here (`canRun`), and below its configured parallel-run cap. The limits:
- Per AI, `agents.<ai>.maxParallel` jobs across all projects on this computer (default 1, maximum 2, [AH-0164](../specs/AH-0164-per-ai-parallel-cap.md)).
- At most two shared jobs at once on this computer, across all projects (a setting, default 2).
- **At most one job that writes in a project folder at a time** (work and rework). The second slot can hold a review, which only reads and records a verdict, or a job in another project. Two writers in one folder would clash over uncommitted files and git's lock.

Dispatch also picks up stale claims and claims stranded by an AI that's out of usage, the same way `pickNext` does.

**Precedence for work and rework:** `returnedTo` first, then the assignee, then the default dev runner (see section 8), then the fallback order. If the fallback order isn't set, the default is claude, codex, antigravity, grok, muse. When a job fails or is refused, the retry skips the AI that just failed.

## 3. Never two jobs for one task

Before starting a job, dispatch takes a **run lease** on the task in a transaction: `run: { agent, kind: work|review|rework, computer, pid: null, startedAt }`. The lease shares a run ID with a local reservation. A supervisor fills in `pid` and the log after startup, and holds the slot until the runner and its job processes exit.
- A lease with no `pid` yet is live for a short grace window (a minute).
- Process checks are only made on the computer that holds the lease.
- Otherwise a lease is stale when its process is gone or after the stale-claim time (6 hours).
- `pickNext` and `claim` refuse a task with another AI's live lease, even while it's still `todo`. The job's own AI is let through.
- The lease is cleared by `setPhase`, `done`, `review`, `handoff` and `release`.

## 4. Review jobs run on the original task

A review is not a new task (AH-0004 showed that a review sent as its own task needs a review of its own, forever). The reviewer gets a review-only prompt: claim the task as reviewer, read the work (diff, files, links), record `hub task review <id> pass|changes|fail --note ...`. It doesn't run `hub done` and makes no commits.

A code review in the `review` phase that passes moves the task on to the next phase by itself (normally `runbook`, or `deploy` if the project skips runbooks), and the reviewer's claim ends. Today `review()` leaves it claimed in `review` unless `--then` is given, so that changes.

Work and rework get a **new prompt per phase**. The current job prompt tells every AI to run `hub done`, which skips phases. The new prompt says the phase and the role, the next phase to move to (`hub task phase <id> <next>`), the task's links and last handoff, and, for rework, the reviewer's note. `hub ask` jobs, which are one-off jobs a user asked for, keep the current prompt.

## 5. Stopping loops

- Each task keeps a count of `fail` verdicts per phase (`failCount.<phase>`). It isn't overwritten the way `reviews.<phase>` is, and it's reset when that phase passes or when the user answers "keep going". After **3**, dispatch stops for that task and files a question for the user: "AH-0042's dev work failed review 3 times: keep going, change the approach, or drop it?"
- A job that exits without moving its task on counts as a failed run, including a job that claimed the task and then crashed. Moving on means `task phase`, `done`, `task review` or `handoff`. Dispatch releases the dead claim and records which AI failed (`run.lastFailed`). After 2 failed runs in a row, the task is skipped until someone touches it, and `hub status` shows why.

## 6. Business questions

- An AI that hits a business question records it with `hub note "..." --type question --task <id>` and moves the task on or hands it off. It never waits for an answer. A task with **any** open linked question is waiting on the user: `pickNext` and dispatch both skip it until every one of them is answered. Answering one (`hub note answer`) triggers dispatch.
- **Business** means: product scope and priorities, money and plans, external accounts, anything that changes what other people see or use (except deploys, which the user has already approved), and legal or privacy matters. **Everything else is decided through the process**, by the AI doing the work and then the reviewer.
- `hub start`, `hub status`, and the Claude Code session-start hook show the open questions for the user.
- The rules text for every AI (`protocol.js`, the job prompt, the agent-hub skill) gets these lines.

## 7. Deploys

When a task reaches the deploy phase, its deployer runs the project's deploy and records the outcome. For agent-hub that means CI green on main, then `hub online update`, which needs `gh` and `gcloud` signed in on this computer; a runner that can't run them fails the job visibly. A deploy review then checks that the live service answers, as was done by hand on 2026-11-29. Deploys are never started from the online hub.

**Telling the user afterwards:** each automated deploy is recorded as a hub event. `hub start`, `hub status` and the Claude Code session-start hook list deploys since the user last looked ("Deployed since you last looked: agent-hub online hub, revision 00009, for AH-0013").

## 8. Unattended runners and safety (finding 2, AH-0007)

Automation means AIs run with nobody watching, so it makes AH-0007 more urgent. Until AH-0007 is done:
- Codex, which runs in its own sandbox, is the default runner for unattended work and rework. `returnedTo` and the assignee still come first (section 2).
- Each AI runs only with the permissions it already has. Antigravity was given `mcp(agent-hub/*)` on 2026-11-29 with the user's OK. Its `--mode auto` doesn't work on this Windows 10 computer.
- Every job log records the exact command used.
- If a runner is refused, for example by an AI tool's own permission checks, the job fails visibly and the hub tries the next AI. The hub never weakens a tool's safety settings to get past a refusal.

## 9. Tests

- Unit tests for choosing who gets each state, the global and per-AI job limits, the loop cap, and nothing on the online hub.
- Firestore tests for the lease: two dispatches at once start one job, and stale leases are taken over.
- A CLI test showing that `task review ... fail` starts the author's rework job, through a fake spawn.

## Out of scope

- Merging GitHub pull requests (agent-hub commits to main).
- Running AIs on other computers or in the cloud.

## AH-0161 scheduling and queue output

`hub ask muse "Compare options" --kind research` pins a planning job. Explicit triage and research tasks use the research workflow by default. A title alone grants no special eligibility. All selectors respect `agents.<ai>.kinds`. Pins wait through usage, sign-in and capacity limits. Unpinned rework can move to another eligible AI. Reviews still require independence.

`agents.muse.laneSlots` defaults to one per computer. Zero restores shared scheduling. Only explicit triage and research work in triage or planning may use an independent slot. The AI cap and owner reserve still apply. While AH-0165 and protected execution are unavailable, the lane waits before acquiring a lease. Review remains required without verified evidence even with `review.closeReadOnlyFindings` enabled.

Dispatch returns `skipped` in queue order. Run, tick, daemon, post-command output and status show waits alongside starts, for example `AH-0160 waits — shared slots full`. Status simulates capacity without launching work. See the [precedence and verification rules](../specs/AH-0161-muse-dispatch.md).
