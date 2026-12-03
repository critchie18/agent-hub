# AH-0095: Docs, routing, and process follow-ups — plan

Planning for [#106](https://github.com/critchie18/agent-hub/issues/106) (and [#95](https://github.com/critchie18/agent-hub/issues/95)). This plan only; no implementation in this PR.

## Goal

Fix the model/usage facts hub routes on, make review independence depend on the underlying model family (not just the CLI name), let hub pin the `agy` model, and close the silent-failure gaps (silent fallback, stale usage, 3-fail escalation, stuck/incomplete jobs) — without spending a model turn to check usage and without ever printing raw tool error text.

## Current state (checked 2026-12-03, on `main`)

- `src/routing.js:1-8`: `differentVendor` maps CLI → vendor (`antigravity: google`) regardless of the model `agy` actually runs; `src/delegate.js:54`: `agy` runner is `agy -p` (+ `--mode plan` for reviews), no `--model` pin.
- `src/usage.js`: Grok is `grok usage --json`, documented daemon-route only; on the default route it falls back to "/usage inside grok". Claude reads a saved `claude-usage.json` snapshot with no staleness refusal — it served data ~22h old.
- `src/dispatch.js`: an assigned/requested worker that is usage-blocked falls through to ranked candidates (the 2026-12-03 `hub ask claude` AH-0101 case silently started Codex at 82% weekly vs a 30% reserve). Exit-without-progress is partly handled (`runFailed`, "ended without moving it on", stop after 2 consecutive failures), but a live-but-silent job is not detected.
- README/KB still carry the wrong strings in §1 below (no matches for the corrected forms in `README.md`).

## What changes — proposed PR split

Ship in this order. Slices 1–3 are independent; 4 depends on the model-pin in its own slice; 5 is independent of slice 3 (stuck-job detection does not wait on the no-silent-fallback refusal signal).

| # | Slice | Scope | Depends on |
|---|---|---|---|
| 1 | Docs & KB corrections | README + KB entries: GPT-6.2 Sol / Astra (never bare "GPT-6"); no "Grok Teams Pro" — seats Premium/Super/Ultra (this box: Premium Team); Gemini 4 Neon 512K context, Antigravity 5-hour + weekly windows; Muse switch is `/models`, not `/model ember`. Fix, don't just note, each occurrence. | — |
| 2 | Usage windows, stale data & Grok telemetry | (a) Config table per AI: `vendor, plan, weeklyReset {day,time,timezone}, fiveHourWindow`, seeded with **every** known cell from the #106 table: claude (Anthropic, Pro, Friday 06:00 `America/Chicago`, 5-hour: yes — reset time from `hub usage`); codex (OpenAI, ChatGPT Plus, weekly `unknown`, 5-hour `unknown`); antigravity (Google, Google AI Pro, weekly `unknown`, 5-hour `unknown` — `agy` reports both windows, reset times not yet read); grok (xAI, Premium/Super/Ultra — this box: Premium Team, weekly `unknown`, 5-hour `unknown`); muse (Meta, Muse Code Everyday Usage, weekly `unknown`, 5-hour `unknown`). Only cells that table marks `unknown` stay `unknown` until read from that CLI's own usage command. Show it in `hub usage` and `hub doctor`. (b) Routing auto-pauses over `maxUsedPercent`/reserve and auto-resumes after that window's reset where the table knows it. Where the reset is `unknown`, routing must not invent a schedule or an auto-resume time, and must not disable today's live `maxUsedPercent`/reserve pause on fresh usage. (c) Stale data: `hub usage` refreshes or clearly fails; routing must not decide reserve/`maxUsedPercent` on a snapshot older than a stated TTL (show age, treat as unavailable). (d) Grok: a supported, non-interactive telemetry path on the normal (non-daemon) route so routing sees Grok headroom like the others; no model turn; usage line uses fixed reason text only, never raw tool output. | — |
| 3 | No silent fallback | When the requested/assigned AI is usage-blocked (over reserve/`maxUsedPercent`, or otherwise usage-blocked), dispatch refuses explicitly, leaves the job waiting for that AI, and reports why (`hub status`/`hub run` note). It never silently starts a different AI. Unassigned work keeps the normal ranked fallback. | 2c (freshness) preferred, not blocking |
| 4 | Model-family reviewers + `agy` model pin + #95 profiles | (a) Reviewer identity = model family (Anthropic/OpenAI/Google/xAI/Meta), resolved from the model the runner will actually run, falling back to the CLI vendor map only when the model is unknown. `otherVendorReviewer` compares families. (b) Hub pins `agy --model` (or equivalent) per job kind/routing preference in `RUNNERS.antigravity`; default stays the `agy` default (Gemini 4 Neon) unless pinned. When `agy` reviews Codex or Antigravity work, pin a Gemini model, never Claude. (c) "agy running Claude" is a selectable build option distinct from the `claude` CLI runner. (d) #95, carried in full: per-role Antigravity profiles (build vs read-only review), versioned in hub via `setup-agents` / `--settings` per job kind. Back up the existing `~/.gemini/antigravity-cli/settings.json` first, then write the build and read-only profiles. Passing `--settings` per job kind requires checking whether `agy` merges or replaces the user settings file, and hub must ship the safe behaviour. `hub doctor` checks the deny rules in both profiles. The headless review profile must allow read-only file tools (`read_file` etc.) — headless `agy read_file` was auto-denied on 2026-12-03 and blocked a planning review. A test asserts no deny pattern ends in `"( .*)?"`. | — |
| 5 | 3-review escalation + stuck-job detection | (a) After 3 failed reviews of a phase: stop (existing rule kept), notify the user via an explicit hub question/note naming the task, phase and last verdicts; record the stop on the task; a different AI may take a redesign only when the user says "keep going / change approach" — nobody silently rewrites to pass. (b) Incomplete jobs: process exit without `hub done`/handoff/phase/review already counts as a run failure — keep it, release the claim, reroute/report, never leave claimed. Add the missing half: a live job silent for a long interval after deciding a verdict (Grok ~8 min hang after PASS on AH-0097/PR #107) is flagged quiet/stuck, surfaced in `hub status`, and after a stated timeout treated as a failed run under the same release/reroute rule. | — (independent of slice 3) |

## Roles

- **Builders:** Codex first, then Antigravity, per slice. **Claude is out** of build and review until Fri 2026-12-04 06:05 America/Chicago — assign it nothing.
- **Reviewers:** a different model family from the builder — Grok, Muse, or `agy` pinned to Gemini (slice 4 makes the pin enforceable; until then, verify the reviewer's actual model by hand). Reviewer diffs tests against `main` and rejects weakened/deleted assertions.
- Max 2 concurrent hub jobs; no merge by agents (the user merges); 3-reject stop rule applies throughout.

## Out of scope

Guessing any unseeded usage-window value; spending a model turn or reading stored sign-ins/tokens to get usage; changing the 2-job concurrency limit; deploys or anything user-facing beyond the docs text in slice 1; silently reassigning a blocked job to "keep things moving" (that is the bug slice 3 removes).

## How it will be tested

Per slice, with the repo suite (`npm test`; emulator variant where Firestore state matters). Tests prove the spec — additions welcome, no deleted/loosened assertions.

1. Docs: grep proves no bare `GPT-6`, `Grok Teams Pro`, or `/model ember` remains in README/KB text; corrected strings present.
2. Usage: fake usage rows/clock cover auto-pause over threshold, auto-resume after the seeded Claude Friday 06:00 CT reset, the seeded vendor/plan cells for all five AIs present with only the table's `unknown` cells left unknown, a >TTL Claude snapshot reported stale and excluded from routing, and a Grok row parsed on the non-daemon route with a fixed reason string (assert no raw stderr/token-like text in output). A test with an `unknown` weekly reset asserts no schedule/auto-resume is invented and that today's live `maxUsedPercent`/reserve pause on fresh usage still applies.
3. Fallback: dispatch fixture with the assigned AI over reserve starts **no** job, leaves the task waiting, and emits the explicit refusal; unassigned work still routes by rank.
4. Reviewers & #95 profiles: matrix test — author family × candidate (CLI, pinned model) — `agy`+Claude reviewing Anthropic-family work is rejected, `agy`+Gemini reviewing Codex/Antigravity is accepted; runner-args test asserts `--model` is emitted only when pinned and the review pin is Gemini; "agy running Claude" build option resolves to the `agy` runner, not `claude`. #95: fixture settings file proves backup happens before the build and read-only profiles are written; `--settings` per job kind emits the right profile for build vs review with merge-vs-replace behaviour checked against the installed `agy`; `hub doctor` fails a fixture profile with a broken deny rule; a test asserts no deny pattern in either profile ends in `"( .*)?"`; and the headless review profile is proven to allow read-only file tools (an `agy --mode plan` review job can read a fixture file without an auto-deny).
5. Process: 3rd `fail` files the user question, stops dispatch for that task, and no rework starts until the user answers; exit-without-progress releases the claim and counts a failed run; a silent-after-verdict job (fake clock/process) is reported stuck and then failed under the same rule, while a normally progressing job is untouched. Slice 5's incomplete/stuck-job detection does not depend on slice 3.

## Business questions

None blocking. Anything product-scope/priority that surfaces during spec goes to the user as a `hub note --type question --task AH-0095`; work continues on the rest.
