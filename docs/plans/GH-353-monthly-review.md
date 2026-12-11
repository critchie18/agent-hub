# GH-353: monthly workflow suggestions

Step 5 of 5 of the approved workflows design (Casey, 2026-12-10). Builds on GH-349 (workflows and shared settings with help), GH-351 (roles) and GH-352 (models).

## Goal

Once a month, one AI looks at how each workflow did and suggests changes to workflows, roles or models, as questions for Casey. Off by default. It never changes a setting itself: Casey decides.

## Research (checked 2026-12-11)

- Every task keeps its history (`tasks/<id>/events`): created, workflow (a later one with `from` is a move up), skip, phase (including moves back), review (with the verdict), done, handoff. Closed tasks (done or cancelled) have `doneAt`. That is enough to count, per workflow, what the issue asks for, without pilot metrics, which are a per-computer setting and usually off. `task.metrics.ciFailures` is added when it is there.
- There is no per-job usage record. Each AI's turns (a step finished, a review, a handoff) are the closest measure from history, so the report calls them "a rough measure of usage". `hub usage` still shows what each plan has left.
- Work that runs on a schedule happens in the daemon's pass (`tick` in `src/daemon.js`), which every computer with a daemon runs. Filing is made once for every computer with a create-only record (`reports/workflows-YYYY-MM`).
- A research task in the plan step has no review gate (`gateFor`) and is the kind of job Muse is allowed. Its usual plan prompt asks for a plan file and a pull request, so the review gets its own prompt.
- Jobs reach `hub` through the job broker, which allows no `config`, `workflow`, `role` or `model` command but does allow the MCP tools, so the hub refuses setting changes in the place they all go through (`hub config set|unset` for shared settings, `src/cli.js`).
- Vendor terms: one research job a month on a plan, run like every hub job. Logged in `docs/compliance/vendor-terms-log.md`.

Go.

## What it does

- `reports.monthlyReview` (shared, everyday setting): `off` (default) or the project to file the review task in, with built-in help (`hub config help reports.monthlyReview`).
- `hub report workflows [--month YYYY-MM] [--project <name>]` and the `hub_report_workflows` tool: the report for any month (last month by default, months in UTC), per workflow and in total: finished, cancelled, reviews, sent back (changes or fail), moved back, moved up, changed to a lighter workflow, CI failures, steps skipped, median hours from created to finished, AI turns. Uses no AI.
- The daemon's first pass of a month files "Monthly workflow review: <Month>": a research task (workflow `research`, triage skipped, starting at plan, priority 3) whose details hold the report and the current workflows, roles and models. Nothing is filed when no task closed that month, when the project doesn't exist, or when the `research` workflow was removed (the last two are said once in the daemon log). Only the fixed title is checked against `workflows.forced`, since the report quotes the forced topics themselves.
- The job's prompt: read the report, record at most five suggestions as `hub note "..." --type question --task <id>` with the numbers and the command Casey would run, never change a setting, no files or pull requests, then `hub done`.
- While the review job runs, no AI can change a shared setting (a job's commands can't always be told apart from another AI's, for example through the broker); the AI that claimed the review can't either. Casey can always change them from a terminal.

## Checks

- Unit: counting per workflow (moves back and up, skips, verdicts, turns, median, the month's bounds, tasks outside the month left out); the setting's values; filing once (in a process and across computers), nothing when off or when no task closed, a note once for a missing project, the claim given back when filing fails; the job's prompt.
- Firestore: the report from real task history through the command and the tool; the setting through the settings API with help; filing once; the task's workflow and skip; the refusal while claimed and while running, and the person still able to change settings.
