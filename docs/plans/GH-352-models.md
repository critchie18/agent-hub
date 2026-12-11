# GH-352: a model for each AI, per step

Step 4 of 5 of the approved workflows design (Casey, 2026-12-10). Builds on GH-349 (shared settings with help) and GH-351 (role steps).

## Goal

Each AI's model, and effort, for hub jobs is a setting: one choice for all its jobs, and optionally another for single steps (for example Opus for plan and review, Sonnet for code). Only models the AI's own plan includes, never API billing or paid extra usage.

## Research (checked 2026-12-11)

On pvm-ai, each tool's own help and model list (listing models sends no prompt, so it costs no usage):

| AI | Version | Model flag | Effort flag | Model list |
| --- | --- | --- | --- | --- |
| Claude Code | 2.1.345 | `--model` | `--effort low\|medium\|high\|xhigh\|max` | none; aliases `sonnet`, `opus`, `haiku` or full names |
| Codex | 0.174.0 | `exec -m` | `-c model_reasoning_effort=...` | `codex debug models` (gpt-6.2-sol, gpt-6.2-astra, ...) |
| Antigravity | 1.5.28 | `--model` | `--effort none..max` | `agy models` (Gemini models, and also Claude models) |
| Grok Build | 2.0.15 | `--model` | `--reasoning-effort` | `grok models` (on cursor.com: Grok and many other companies' models) |
| Muse Code | 1.4.28 | `exec --model` | `--reasoning-effort none..max\|ultra` | `muse exec --list-models` (muse-wonder, muse-ember, muse-spark) |

Vendor pages: Claude Code's model docs (code.claude.com/docs/en/model-config) say Opus is the default on Pro, and that Fable and some 1M-context models "Require usage credits" (paid beyond the plan). OpenAI's Codex pricing page could not be read from this environment; the hub never turns on Codex credits, and `codex debug models` lists what the signed-in plan offers.

## What it does

- `models.perAi` (shared): `{ "<ai>": "<model>" | { "model", "effort", "steps": { "<step>": "<model>" | { "model", "effort" } } } }`. Steps are the role steps. A step's choice comes first, then the AI's, then the default.
- Defaults keep today's behavior: Claude `sonnet` at `medium` (user decision n-addhs); Grok `agents.grok.model` from `config.json`, else `grok-4.7`; Codex, Antigravity and Muse their tool's own default.
- Only the AI's own company's models: Antigravity and Grok's cursor.com sign-in offer other companies' models, and using them would make a "different company" review a same-company one. Claude's Fable and `[1m]` models are refused (they can use paid usage credits). Muse's `ultra` effort isn't offered (unclear whether it stays in the plan).
- `models.whenLimited` (shared): `next-ai` (default, as today) or `wait` (hold a step for its out-of-usage first-choice AI). There's no "switch to a cheaper model" option: limits belong to the plan, and changing model to get past one could count as getting around a limit.
- `hub model list` / `hub model set <ai> <model|default> [--effort <level>|default] [--step <step>]`, and the `hub_models` / `hub_model_set` tools. Changes are recorded like every shared setting.
- Each tool gets its own flags (`src/delegate.js`), only when a choice is set.
- `hub doctor` checks each chosen model against the tool's own model list on that computer.

## Checks

- Unit tests: parsing and refusals; which choice a job gets; each tool's flags; the model-list parsers; `whenLimited` wait and next-ai; the doctor check.
- Firestore test: `hub model set` and the settings API, with refusals, history and help, and a job's config carrying the shared choice.
