# GH-349: workflows, AI roles and models (step 1 of 5)

Casey approved this design on 2026-12-10 (the full design doc is linked from issue #349). Issues: #349 (step 1, this change), #350 (triage and test steps), #351 (primary roles per AI), #352 (model per AI and per step), #353 (optional monthly suggestions).

## Decisions (Casey, 2026-12-10)

- Steps are named by the job, never by an AI. Which AI does each step is a setting.
- **Plan** answers "should we, and can we?": goal, scope and what is left out, rough steps, risks, research of docs, configs and vendor terms that proves it is possible and allowed, and a go or no-go. A blocker stops the task and goes to the person.
- **Spec** answers "exactly what will it do, and how do we prove it?": exact behavior, edge cases, error messages, and the checks (tests) that prove it. Every behavior has a check.
- Workflows are an editable table. Built in: full, standard (the default), quick-fix, fast-track, research.
- Everything is a setting, except three fixed rules: a different company's AI reviews all code, only the person merges, only the person approves deploys.
- Settings are API endpoints (the hub's MCP tools, on each computer and on the online hub), with built-in help for every setting.
- AIs may change everyday settings through the API at the person's word. Loosening a protection only happens once the person confirms it.

## What step 1 builds

1. **Shared settings** in the hub database (`settings/shared`, history in `settingChanges`), laid over `config.json` so every computer behaves the same. `hub config help|list|get|set|unset|history` and the MCP tools `hub_settings_help`, `hub_settings_list`, `hub_settings_get`, `hub_settings_set`, `hub_settings_unset`. Every change records who made it, who asked and the old value.
2. **Help** for every setting (`src/settings.js`, `settingsHelp`): what it does, allowed values, default, current value, where it is kept, who may change it, an example, and a link to `docs/settings.md`.
3. **Workflow settings**: `workflows.list`, `workflows.default` (`standard`, or `none` for the old free movement), `workflows.forced` (topics that always use `full`; removing one is a protection), `workflows.goesLiveByDefault`.
4. **Tasks follow their workflow** (`src/task-workflows.js`): a new task copies its workflow's steps (`task.steps`), so edits only affect new tasks. Moves go to the next step; a phase the workflow lacks goes on to the next step (fixes #320); jumping over a step still to do is refused. `runbook?` and `deploy?` run only when the task goes live.
5. **Commands and tools**: `hub task new --workflow --skip --skip-why --goes-live|--no-goes-live`, `hub task workflow <id> [<name>]` (any AI may move up; lighter is the person's), `hub task skip <id> <step> --note` (an AI must say why; review can't be skipped), `hub task live <id> on|off`, `hub workflow list|show|set|remove|default`, and MCP tools `hub_task_workflow`, `hub_task_skip`, `hub_workflow_list`, `hub_workflow_set`, `hub_workflow_remove`.
6. **Prompts**: the plan and spec job prompts use the approved definitions; a job's "move it on" line names the task's own next step; a reviewer is told to check any skipped step's reason.

## Out of scope here (later steps)

- Triage and test as their own steps, CI as a required check, and step descriptions as settings (#350).
- Primary roles per AI, wait-or-move when the first choice is busy, and removing the off switch of `review.crossVendor` for code (#351).
- Models per AI and per step (#352), with a vendor-terms log entry.
- Per-project overrides of shared settings, and a queue of loosening changes waiting for the person (today the API refuses them with the command for the person to run).

## Vendor terms

Read `docs/compliance/vendor-terms-log.md` before this change. Step 1 doesn't change how any AI is run, signed in or billed (it changes which phases a task goes through and where settings are kept), so it needs no log entry. Step 4 (models) does.

## How it is tested

- `test/unit.test.js` (GH-349): step validation, settings fallbacks, who picks the workflow, forced-topic matching, effective steps, where a move goes, skip refusals, moving up, help for every setting, and the shared-setting checks.
- `test/firestore.test.js` (GH-349): tasks get their workflow's steps; moves, redirects, skips, moving up and the person-only lighter move; edits affect new tasks only; the settings API through MCP (help, set with who asked, the refused loosening, the person's change, history, the online hub refusing a computer's setting). Older tests run with `workflows.default` set to `none`.
