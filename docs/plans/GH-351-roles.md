# GH-351: primary roles for each AI

Step 3 of 5 of the approved workflows design (Casey, 2026-12-10). Builds on GH-349 (shared settings, workflows) and GH-350 (triage and test steps).

## Goal

Each AI has primary roles: the steps it is first choice for. Roles are a setting, changeable through the settings API with built-in help, never a lock. Work still gets done when an AI is out of usage.

## What it does

- `roles.primary` (shared): `{ "<ai>": ["<step>", ...] }`. Steps by job: triage, research, plan, spec, design, code, test, review, runbook, deploy. Defaults (design doc): Claude code; Antigravity plan, spec, design; Codex review; Grok test, runbook; Muse triage, research. An AI not listed keeps its default; `[]` means none.
- `roles.whenBusy` (shared): `wait` (default) or `next`, for a first-choice AI that is only busy.
- `hub role list` / `hub role set <ai> <steps>`, and the `hub_roles` / `hub_role_set` tools. Changes are recorded like every shared setting (`hub config history`).
- Picking an AI for a job (`src/dispatch.js`, `src/routing.js`):
  1. drop AIs not allowed the kind of job (`agents.<ai>.kinds`);
  2. drop AIs out of usage or near their reserve (PR 342);
  3. for a review, drop the author, and for code any AI from the same company;
  4. a project's own reviewer for the step (`hub task reviewers`) first; then AIs with the step as a primary role, most usage left first; then `routing.prefer` (still read); then the rest, most usage left first;
  5. a first-choice AI that is only busy holds the job under `wait`.
- Code reviews always need a different company: `review.crossVendor: false` now only covers other steps' work (dispatch and `hub task review`).

## Folded in

`routing.prefer` (now after roles, and no built-in Muse preference: Muse's triage and research are its default roles), the preferred coder (`devRunner`, now after roles), per-step reviewers (`hub task reviewers`, still first for their project).

## Checks

- Unit tests: role parsing and defaults; ranking puts role AIs first and orders by usage; whenBusy wait and next; an AI out of usage is passed over; code review never goes to the author's company even with `review.crossVendor` off.
- Firestore test: `hub role set` and `hub config set roles.*` through the settings API, with history and help.
