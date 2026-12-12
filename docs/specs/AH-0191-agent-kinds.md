# AH-0191 spec: per-AI job kinds (Muse = triage and research only)

Plan: `docs/plans/AH-0191-agent-kinds.md` (reviewed, pass). Casey's 2026-12-06 revision
governs: `agents.<ai>.kinds` is the **only** eligibility rule. There is no Muse
exception and no hard-coded Muse list. A person-directed `hub ask muse` for
non-triage/research work is **refused** unless Casey widens the setting at a terminal.
This replaces the original task's "person-directed hub ask muse still works" for
out-of-scope kinds. Tests and docs must say so plainly.

The core rule already exists (PRs #345, #347; `src/agent-kinds.js`). This spec
fixes the behavior it must have and the checks that prove it. Code changes happen
only where a check fails (a demonstrated gap). Out of scope: AH-0161 (Muse's own
slot, wider queue reporting) and AH-0165 (Contributor mode, run caps). They reuse `kindRefusal`.

## Behavior

### B1. Kinds and defaults
- Job kinds: `triage, research, work, rework, review`.
- Defaults: Muse `[triage, research]`. Claude, Codex, Antigravity, Grok: all five.
- `jobKindOf(task, jobType)`: `review` jobs are `review`. A task in phase `triage` is
  `triage` (also when sent back). In `planning`, a task whose kind or title is triage/scan
  or research is `triage`/`research`. Anything else is `rework` when sent back to its
  author, else `work`. In any other phase, triage/research titles are `work`.
- Names that aren't runnable AIs (a person, `grok-bot`) are never limited.

### B2. The setting
- `hub config get|set|unset agents.<ai>.kinds`. Value: a comma list or JSON array,
  case-insensitive, de-duplicated, saved in JOB_KINDS order. An empty list is allowed (AI takes nothing).
- Unknown kind: `agents.<ai>.kinds: unknown job kind "x" (kinds: triage, research, work, rework, review).`
  Wrong type: `... must be a list of job kinds (...), not <value>.`
- An invalid value already in config.json is ignored: the AI's **default** applies (Muse
  stays narrow, never "everything"). It is reported as a diagnostic
  (fix: `hub config unset agents.<ai>.kinds`) by `hub config get`, `hub doctor`, `hub status`.
- Narrowing is open to anyone. Adding any kind (set, or unset back to a wider default)
  needs a person at an interactive terminal: refused with `--agent`, with no TTY, and via MCP.
  Other keys in `agents.<ai>` are kept. Each write makes a backup and an audit entry.

### B3. Refusal text
`kindRefusal` returns `<ai> takes only <kinds joined by " and " | "no"> jobs (agents.<ai>.kinds), not <kind>`.
Every surface below shows this text (or the sentence containing it).

### B4. Every path respects it
No path may start, offer, assign or record a job for an AI whose kinds leave out the job's kind:
1. **Dispatch (`nextJob`/`selectJob`)**: work, rework (`returnedTo`), assigned tasks
   (`assignee`), runbook/deploy-phase work, and reviews. A job left for such an AI goes to
   another eligible AI instead of waiting for it.
2. **Review choice**: the configured reviewer (`hub task reviewers`) is skipped when it may
   not review; `preferredReviewer` returns null for it; fallback ranking excludes it;
   same-vendor and breaker exclusions still apply. The final launch re-checks: `startJob()` (src/delegate.js) calls `taskKindRefusal` and throws before spawning.
3. **All other eligible AIs out or limited**: the job stays waiting (no job, no error).
   Allowed kinds (Muse triage and research) still run in that state.
4. **`hub start` / `hub claim` / `pickNext`**: never offers or lets the AI claim a job of
   an excluded kind. `hub start` prints
   `The hub gives <ai> only <kinds> work here (agents.<ai>.kinds). Given anything else, hand it off: ...`.
5. **`hub ask <ai> "job"`**: refused before a task is created, with
   `<refusal>. Ask another AI, or the person can change what <ai> takes: hub config set agents.<ai>.kinds <kinds> (in a terminal).`
   Allowed kinds (triage/research text, or `--kind`) are queued and, with a runner, started.
   `--phase` is respected when classifying. No task is created on refusal.
6. **`hub task reviewers <phase>=<ai>`**: refused when the AI's kinds leave out `review`.
   `hub task review` by such an AI is refused.
7. **Roles (`hub role list`; MCP tool `hub_roles`)**: primary roles are preferences only; an excluded AI is
   passed over. `hub role list` shows "may take" per AI.
8. **Widening takes effect**: when a person adds a kind, dispatch, ask and reviewers follow
   the new list. Narrowing any other AI works the same way (e.g. Codex = review only).

### B5. The reason is shown
- When a job is skipped for this reason, `hub run`, `explainQueue` and `hub task show`
  carry the refusal text, **including when another AI wins** the job (e.g. "skipped muse: muse takes only ...")
  and when no AI is eligible (the task waits, the reason names the refusal).
- Exactly what each prints. `explainQueue()` returns `{ id, title, why }`: when no job is
  selected, `why` holds the refusal; when a job is selected `why` is `null` today, and that
  stays (the winner is not a "why waiting"). `hub run` prints dispatch's `started[].reason`,
  which lists the candidates skipped ahead of the winner (`skipped muse: <refusal>`). `hub task show`
  prints the latest dispatch reason recorded for the task (the same text).
- Reviews: the dispatch pre-filter (`!excluded(a)`, src/dispatch.js ~185-221) must not drop an
  AI whose kinds forbid review without a reason. If the check finds it vanishes silently
  (all other reviewers out, or another AI wins), route it through `considered`/`explainGuard`.
- Marked `out` vs usage-limited: an AI explicitly marked `out` is skipped as "out of usage"
  and gets no kinds line (`guardReasons` filters `c.out`). An AI that is merely usage-blocked
  (`usageBlock`) or has no runner yields the kinds refusal first. This is intended: kinds
  are checked before usage.
- A filtered candidate must never vanish without a reason in those views. If a check
  below finds one that does, fix only that omission.

### B6. No vendor or billing change
Nothing here changes sign-ins, usage reads or billing, and no check calls a live Muse.
Tests use fake runners and temp folders only.

## Checks (every behavior has one)

Existing tests (verify they still pass; do not duplicate):
- **E1** `unit: AH-0191: job kinds per AI...` (B1, B2 parsing, B3, defaults, fallback on invalid).
- **E2** `unit: dispatch never gives Muse code, rework or reviews, even with every other AI out` (B4.1, B4.2, B4.3, B4.8, B5 for guardSkipped and reviewSkipped).
- **E3** `unit: widening job kinds... person at a terminal` (B2 authorization, preservation of siblings, unset).
- **E4** `firestore: Muse is offered and can claim only triage and research; it is never a phase reviewer` (B4.4, B4.6).
- **E5** `firestore` lines ~677, ~1194, ~1872 (review never to Muse, `hub ask` refusal, B4.5).

New or extended checks (add where not already covered; fix code only if one fails):
| ID | Behavior | Check |
|----|----------|-------|
| N1 | B2 | `hub config get agents.muse.kinds` with an invalid saved value returns the default and a diagnostic with `hub config unset ...`; the same diagnostic appears in `hub doctor` and `hub status`. Known gap to close in dev: today `hub config get` returns only `warning: diag.message` (no `diag.fix`) and `hub status` prints only `parallelCaps.errors`; both are intentional failing checks. |
| N2 | B2 | Empty list `set agents.codex.kinds ""` saves `[]`; dispatch gives Codex nothing; refusal says `takes only no jobs`. |
| N3 | B4.1 | A runbook-phase and a deploy-phase task are never started for Muse (kind `work`), even with all others out. |
| N4 | B4.3 | With all others out, a `research` planning task still starts on Muse while a dev task in the same project waits. |
| N5 | B4.2 | `preferredReviewer` returns null when the chosen reviewer may not review; when the author and any same-vendor candidates are excluded and all other eligible reviewers are out, fallback never selects Muse. |
| N6 | B4.5 | `hub ask muse "build x"` throws the full refusal message and the task count is unchanged; `hub ask muse "research x"` and `hub ask muse "triage x"` succeed. `hub ask muse --kind research` is treated as research only in planning. `hub ask grok-bot "build x"` is not limited. |
| N7 | B4.5 | After a person widens Muse to include `work`, `hub ask muse "build x"` succeeds. This is the "person-directed ask still works only when Casey widened the setting" check. |
| N8 | B4.6 | `hub task reviewers dev=muse` is refused with the refusal text. After widening to include `review` it is accepted. |
| N9 | B4.7 | `hub role list` output lists `(may take: triage, research)` for Muse and a role naming Muse for dev work does not make dispatch pick it. |
| N10 | B5 | Dev task, order puts Muse ahead of Codex, Codex available: `hub run` `started[].reason` contains `skipped muse: muse takes only triage and research jobs`; `explainQueue().why` is `null` (job selected); `hub task show` prints the same reason. With all others out: no job, `explainQueue().why` contains the refusal. |
| N14 | B4.2 | `startJob()` throws the `kindRefusal` text and never calls `spawnFn` for a disallowed kind, for both a work job and a review job. |
| N15 | B5 | Same two cases as N10 for a **review** task (Muse ahead of Codex in the order, and Muse as configured reviewer): another AI wins and the reason names Muse's refusal; all other reviewers out gives no job and `why` names the refusal. Muse never disappears silently. |
| N16 | B1 | Cite GH-350 (test/firestore.test.js ~3026) plus a check: phase `triage` (also reworked back in triage) and a planning-phase `scan` title give kind `triage`; a `scan` title in phase `dev` gives `work`. |
| N17 | B2 | Widening writes a backup file and an audit entry; widening inside a hub job (`HUB_RUN_ID` set / personCheck) is refused; narrowing in a job works. |
| N18 | Edge | Non-object `agents` or `agents.<ai>` in config.json: `set agents.muse.kinds ...` fails with a clear error; reads fall back to defaults. |
| N19 | Edge | Muse with no runner, and Muse usage-blocked, each yield the kinds refusal for a dev task; Muse marked `out` is skipped as out of usage with no kinds line. |
| N11 | B4.1 | `returnedTo: 'muse'` and `assignee: 'muse'` tasks go to another AI and, when all others are out, produce no job and a reason (extends E2 to explainQueue). |
| N12 | B6 | A grep-style test: `src/agent-kinds.js`, `src/dispatch.js` contain no hard-coded `'muse'` eligibility list outside `DEFAULT_AGENT_KINDS` (the "no hard-coded rule" requirement). |
| N13 | B4.8 | Narrowing Codex and Claude to `review` sends dev work to the next AI (extends E2's last case). |

## Edge cases
- Kinds saved in a different case or with duplicates are normalized on read and set.
- A task with no phase counts as `dev` (work).
- `agents` or `agents.<ai>` in config.json not an object: `set` fails with a clear error; reads ignore it and use defaults.
- A triage-titled task in phase `dev` is work, so Muse is refused (not triage).
- Missing runner or usage-blocked Muse: kinds are checked first, so the reason is the kinds refusal (N19). An AI explicitly marked `out` is skipped as out of usage.

## Done when
All E and N checks pass in `npm test` (unit), the Firestore emulator suite passes,
PR CI is green, `docs/settings.md` states that out-of-scope `hub ask` is refused unless
Casey widens `agents.<ai>.kinds`, and every B behavior has a named check above.
