# AH-0013: Automate the dev loop

**Goal.** The hub runs development by itself. When a task changes state, the hub starts the right AI on the next step: a review, rework after a review, or the next phase's work. The user is asked only business questions.

**Decisions already made by the user** (hub notes n-6ay7c, n-b7d45):
- Every phase's work is reviewed by a different AI. Antigravity reviews planning and spec.
- Deploys go live on their own once the deploy work passes review and CI is green. The user hears about it afterwards.
- At most **two** AI jobs run at the same time on this computer.

## 1. What triggers a job

One function, `dispatch(project)`, runs after every command that changes a task: `task phase`, `done`, `task review`, `ask`, `claim`/`start`, `handoff`, `release`, and the GitHub sync. It's also available as `hub run` for a manual nudge. It runs after the database write, never inside a transaction, and it never fails the command that called it; problems are printed as notes.

It does nothing on the online hub (Cloud Run has no AI tools; `canRun` already says no).

## 2. Who gets each state

For each open, unclaimed task in the project, in priority order:

| Task state | Who is started |
|---|---|
| Waiting for review (`review` set, or phase `review`) | The phase's chosen reviewer (`hub task reviewers`). Otherwise the first AI in the fallback order that didn't do the work, isn't out of usage, and can run here. |
| Sent back after `changes`/`fail` | `returnedTo` (the author), if it can run; otherwise the next AI in the fallback order. |
| Work to do in a phase | The assignee if there is one, otherwise the first available AI in the fallback order. |
| Waiting on the user (open business question) | Nobody. |

"Available" means: not out of usage, installed here (`canRun`), and not already running a hub job. The rule is one job per AI and at most two jobs in total (a setting, default 2).

## 3. Never two jobs for one task

Starting a job takes a **run lease** on the task in a transaction: `run: { agent, kind: work|review|rework, pid, log, startedAt }`. Dispatch skips tasks with a live lease. A lease ends when the job finishes its step (claim, then done/review/handoff), or it's considered stale when its process is gone or after the stale-claim time (6 hours). The job's own `hub claim` must accept its lease.

## 4. Review jobs run on the original task

A review is not a new task (AH-0004 showed that a review sent as its own task needs a review of its own, forever). The reviewer gets a review-only prompt: claim the task as reviewer, read the work (diff, files, links), record `hub task review <id> pass|changes|fail --note ...`. It doesn't run `hub done` and makes no commits. Work and rework jobs get the existing job prompt.

## 5. Stopping loops

- After **3** `fail` verdicts on the same phase of a task, dispatch stops for that task and files a question for the user: "AH-0042's dev work failed review 3 times: keep going, change the approach, or drop it?"
- A job that exits without moving its task on (no claim, no done/review/handoff) counts as a failed run. After 2 failed runs in a row, the task is skipped until someone touches it, and `hub status` shows why.

## 6. Business questions

- An AI that hits a business question records it with `hub note "..." --type question --task <id>` and moves the task on or hands it off. It never waits for an answer. The task is marked waiting on the user, and dispatch skips it until the question is answered (`hub note answer`), which triggers dispatch.
- **Business** means: product scope and priorities, money and plans, external accounts, anything that changes what other people see or use (except deploys, which the user has already approved), and legal or privacy matters. **Everything else is decided through the process**, by the AI doing the work and then the reviewer.
- `hub start`, `hub status`, and the Claude Code session-start hook show the open questions for the user.
- The rules text for every AI (`protocol.js`, the job prompt, the agent-hub skill) gets these lines.

## 7. Deploys

When a task reaches the deploy phase, its deployer runs the project's deploy (for agent-hub: CI green on main, then `hub online update`) and records the outcome. A deploy review then checks that the live service answers (as was done by hand on 2026-11-29). Deploys are never started from the online hub.

## 8. Unattended runners and safety (finding 2, AH-0007)

Automation means AIs run with nobody watching, so it makes AH-0007 more urgent. Until AH-0007 is done:
- Prefer Codex, which runs in its own sandbox, for unattended dev work and rework, unless a review rule or assignment says otherwise.
- Every job log records the exact command used.
- If a runner is refused, for example by an AI tool's own permission checks, the job fails visibly and the hub tries the next AI. The hub never weakens a tool's safety settings to get past a refusal.

## 9. Tests

- Unit tests for choosing who gets each state, the two-job limit, one job per AI, the loop cap, and nothing on the online hub.
- Firestore tests for the lease: two dispatches at once start one job, and stale leases are taken over.
- A CLI test showing that `task review ... fail` starts the author's rework job, through a fake spawn.

## Out of scope

- Merging GitHub pull requests (agent-hub commits to main).
- Running AIs on other computers or in the cloud.
