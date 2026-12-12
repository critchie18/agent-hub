# AH-0192 plan: every rule and workaround is a documented hub setting

## Goal

Casey's decision n-5gd6r (2026-12-06): any rule or workaround in Agent Hub is a validated setting (a key in `~/.agent-hub/config.json`, or a shared hub setting, with a safe default, changed through `hub config`) and is documented in `docs/settings.md`, `docs/rules.md` and `hub config help`. A rule that must never be loosened stays in code, but is listed as fixed and says why.

## Scope

In: an inventory of hard-coded rules, limits and hand-edited local files; a verdict for each (setting, or fixed); the split into build tasks.
Left out: the build itself (each child task below does it, one PR each), and changing any vendor sign-in or billing behaviour.

## Where we are (checked on main f06991f)

- Foundation exists: `src/settings.js` (schema), `hub config list|get|set|unset|help|history`, MCP `hub_settings_*`, `docs/settings.md` (about 25 documented keys: `agents.<ai>.maxParallel`/`kinds`, `guard.*`, `review.*`, `phases.bySize`, `route.cloudBuild`, `jobs.*`, `workflows.*`, `roles.*`, `models.*`, `reports.monthlyReview`), and `docs/rules.md` (a register; 9 rows so far).
- Already a setting: `reviewTools` (PR #222), the per-AI cap, kinds, review retries and the guards.
- Child tasks already filed by triage: AH-0193, 0194, 0195, 0196, 0197, 0198 (plus 0183, 0184, 0225 for parts).

## Inventory and verdict

| # | Item (file:line) | Verdict | Setting and default | Task |
| --- | --- | --- | --- | --- |
| 1 | Runner flags and permission modes: Claude `--permission-mode` and `--allowedTools` (`src/delegate.js:270-276`), `CLAUDE_GIT_TOOLS` (`:29`), Codex `--sandbox` (`:288`), Grok `--permission-mode` (`:324`), Muse flags | Setting for the grant lists, fixed for the bans | `runners.<ai>.allow` (extra read/command grants, validated against a per-AI allowed set); banned flags (`--dangerously-*`, approval-off, sandbox-off, `--trust-workspace`) stay fixed and are listed in `docs/rules.md` | AH-0193 |
| 2 | Antigravity build allow rules and prompt text (`src/delegate.js:112-161`, `:384`), no hand-written `~/.gemini` settings (`:91`) | Setting for the command list; the secret-path and shell-metacharacter denials stay fixed | derived from `runners.antigravity.allow`, so the prompt and the rules cannot differ | AH-0193, 0183, 0184 |
| 3 | `DEFAULT_REVIEW_TOOLS`, `REVIEW_REQUIRED` (`src/delegate.js:35-40`) | Done (`reviewTools`); move under `hub config` and `docs/settings.md` | `reviewTools` | AH-0194 |
| 4 | Dispatch order, max jobs, default dev runner (`src/dispatch.js:33-35`), `DISPATCH_AFTER` (`src/cli.js:527`), `PHASE_WORK` (`src/delegate.js:366`) | Setting for order, max jobs and dev runner; phase text is fixed process, documented in `docs/rules.md` | `dispatch.order`, `dispatch.maxJobs`, `dispatch.devRunner` | AH-0195 |
| 5 | Review policy: different-vendor reviewer, one writer per folder, gated phases (`src/workflow.js:17,24`) | Fixed for code (Casey's rule); already `review.crossVendor` for other steps | none new; document as fixed | AH-0195, 0197 |
| 6 | Limits: daemon interval and pass cap (`src/daemon.js:16,176`), start grace (`src/runs.js:10`), usage TTL and probe timeout (`src/usage.js:38-39`), usage hold (`src/usage-limit.js:17,19`), review retries and posting lock (`src/review-runs.js:14-18`), outage notify (`src/outages.js:21`), `gh` timeout (`src/github.js:40`), create lock (`src/sync.js:128`) | Setting, each with a bounded range so none can be set to 0 or unlimited | `limits.daemonIntervalSec`, `limits.passMaxMinutes`, `limits.startGraceSec`, `limits.usageTtlMin`, `limits.usageHoldMin`, `limits.ghTimeoutSec`, and so on; `review.retries` exists | AH-0196 |
| 7 | Review packet caps (`src/review-packet.js:30`) | Setting (already reads config keys); document | `reviewPacket.*` | AH-0194 |
| 8 | Remote token lifetimes and body cap (`src/remote.js:21-24`), broker header cap (`src/broker.js:40`) | Fixed (security); document why | none | AH-0197 |
| 9 | Guard patterns (`src/guard.js:34-221`), usage-limit text patterns (`src/usage-limit.js:27-48`), sign-in probes and API-key detection (`src/signin-guard.js:217-381`), `gitread.js:167` risky config | Fixed (security and vendor-terms enforcement); the on/off modes are already settings (`guard.*`) | none | AH-0197 |
| 10 | Workarounds: `jobs.runAs`, `jobs.shareDir`, `jobs.brokerSocket`, `person.*` | Already settings | extend the register | AH-0197 |
| 11 | Task title and GitHub title sync | Command, not a setting | `hub task title` | AH-0198 |
| 12 | `jobs.countProcesses`, `jobs.countUnregistered` | Person-only settings | per AH-0225 | AH-0225 |

Each build PR must: add the key to the `src/settings.js` schema with a safe default and validation, route the code through it, document it in `docs/settings.md` and `hub config help`, add the row to `docs/rules.md`, and add tests. Loosening a protection needs the person's interactive terminal, as today.

## Steps

1. AH-0194: finish the schema, the `hub config` coverage of every key and the docs structure (blocks the rest).
2. AH-0193 (P0): runner profiles and banned flags.
3. AH-0195 and AH-0196 in parallel (different files).
4. AH-0197: complete the register, including the fixed items.
5. AH-0198 independently.

## Checked (possible and allowed)

- `src/settings.js`, `docs/settings.md`, `docs/rules.md`, and the constants above, read on main f06991f.
- `docs/compliance/vendor-terms-log.md` and the AH-0193 plan: the settings only choose among native-CLI permissions. They add no API billing, relays or shared sign-ins. Banned flags (approval and sandbox off, workspace trust) stay fixed, so no setting can move a runner outside its vendor's terms. Any change to how a runner is launched needs a dated entry in the vendor-terms log (per CLAUDE.md), which each child PR owes.
- Risk: a setting that loosens a rule is the same as removing the rule. Mitigation: the person-only gate, bounds on every number, and an allow-list rather than free text for runner grants.
- Risk: two sources for one rule (prompt text and enforcement). Mitigation: derive both from the one setting, as `reviewTools` does.
- Risk: churn in `src/delegate.js` and `src/settings.js` between PRs. Mitigation: AH-0194 first, then one PR at a time per file.

## Business questions

None. All verdicts follow Casey's decisions n-5gd6r and the existing rules.

## Verdict

**Go.** It is possible (the schema and CLI exist) and within vendor terms (the bans stay fixed). Hand to the reviewer, then the children proceed in the order above.
