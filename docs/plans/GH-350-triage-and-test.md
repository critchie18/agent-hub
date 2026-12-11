# GH-350: triage and test as steps of their own, with done checks (step 2 of 5)

Step 2 of the workflows design Casey approved on 2026-12-10 (see [GH-349](GH-349-workflows.md) for the decisions). Issue #350.

## What step 2 builds

1. **Two new steps.** The hub's phases are now `triage → planning → spec → design → dev → test → review → runbook → deploy → done`.
   - **Triage** reads a new task, sets its priority, chooses its workflow and leaves out steps it doesn't need (with a reason), or cancels it as a duplicate. Its work is reviewed by a different AI like any other step. It is triage work for `agents.<ai>.kinds` and routing (Muse by default), also when sent back to be redone.
   - **Test** runs the spec's checks and the full test suite against the pull request, reads the automatic tests (CI), and writes a test report as a task note. It never changes code: a failure goes back to code. Test is checked by CI and by the code review that follows it, so moves among code, test and review need no review of their own; leaving test past review needs the code review, as leaving code does.
2. **Built-in workflows** gain the steps: full, standard and quick-fix start with triage; every workflow with code has test after code; research is triage then plan. Fast-track has no triage. Tasks already under way keep the steps they started with.
3. **Choosing the workflow is triage's job.** During triage, the AI doing it may pick a lighter workflow for a task that got the default (`workflowBy` default, a kind, or an earlier triage pick), never one someone picked on purpose, and never away from `full` for a forced topic. Outside triage, lighter stays the person's.
4. **CI must pass** (`workflows.requireCi`, shared, on by default; turning it off is a protection that needs the person). A task with code leaves test, or moves past review, only once the automatic tests on its linked pull request have passed, as last read from GitHub (`task.ci`). A task with a code step and no pull request is refused with the command to link one. The result is cleared when the task goes back to code. Only the person can `--force` past it. A reviewer's pass (or an accepted GitHub review) is kept, but the move it makes waits for the tests (`task.ciHold`): the task moves on by itself once CI passes, or goes back to code if CI fails. The code reviewer's prompt also says to pass only with green CI.
5. **Reading CI** needs GitHub, so it happens on a computer signed in to it: `hub task ci <id>` and the `hub_task_ci` tool; `hub task phase` and `hub done` read it first by themselves when the move needs it; `hub github sync` reads it for tasks in test. The online hub uses the last result. All checks must have finished and passed (neutral and skipped count as passed; cancelled doesn't); no checks at all doesn't pass; more than 100 check runs (one page) isn't counted as passing.
6. **Step descriptions are a setting** (`workflows.steps`): what each step does, what it produces, and its done check, over the texts Casey approved. `hub workflow steps` and the `hub_workflow_steps` tool show them. The job prompt for a step quotes its done check, and so does the prompt of the AI that reviews it. Triage and test prompts don't ask for a branch or pull request.

## Vendor terms

No change to how any AI is run, signed in or billed: reading CI uses the GitHub CLI's existing sign-in on the person's computer, as `hub github sync` already does. No vendor-terms log entry is needed.

## Out of scope here (later steps)

- Primary roles per AI, wait-or-move, and removing the off switch of `review.crossVendor` for code (#351).
- Models per AI and per step (#352).
- `hub ask <ai> --kind triage` jobs keep starting in planning as before; tasks made by `hub task new` and imported GitHub issues use the triage step.

## Tests

GH-350 cases in `test/unit.test.js` (steps, CI state and refusals, review gates, the step-text setting, the person-only turn-off, prompts, reading CI from GitHub) and `test/firestore.test.js` (triage choosing the workflow and its review, triage routing, code → test → review, CI refusals, the person's force).
