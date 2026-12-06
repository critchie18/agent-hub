# AH-0165 · Guardrails for unattended CLI runs

## Goal

Apply Casey’s Contributor mode decision to every Hub-launched Muse job and put a finite limit on unattended work and review runs across all five native CLIs.

## Changes

- Resolve a per-project Contributor mode setting from `~/.agent-hub/config.json` in the common launcher in `src/delegate.js`. Pass `--contributor-mode on|off` on every `muse exec`. Use `gh repo view --json visibility` against the repository the job actually runs in and cache the result by repository identity with a bounded lifetime. Verified public repositories default to `on` and can opt out. Private, internal, and unknown repositories use `off`, including when a visibility refresh fails or configuration requests `on`. [Meta Muse Code configuration](https://dev.meta.ai/docs/muse-code/configuration)
- Set positive, finite limits through local Hub config with documented defaults. Pass Muse `--max-model-steps` (proposed default 200), Antigravity `--print-timeout`, and Claude `--max-turns` when the installed CLI supports it. Give all runners a Hub-enforced wall-clock deadline, including Codex and Claude installations without a verified native cap. Specify how the deadline is enforced after the launcher exits and how a timed-out job releases its lease. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- Pass Grok `--no-auto-update` for every headless work and review run. Document the new settings and defaults in Hub help, the README, and the AH-0013 automated-loop spec. [Grok Build headless guide](https://docs.grok.com/build/cli/headless-scripting)

## Out of scope

Interactive CLI sessions, subscription sign-in and billing, installer changes, concurrency limits, broader vendor guardrails from AH-0162, and the remaining scope of #55 and #62.

## Verification

Extend the existing runner argument tests for work and review across all five CLIs. Use fake subprocesses and clocks to cover public opt-out, private or unknown visibility with a requested opt-in, cache reuse and expiry, remote changes, failed lookups, config defaults and overrides, Claude versions with and without cap support, and deadline cleanup without misreporting a timed-out job as successful. Verify flag support independently using installed CLI help or a local parser check that makes no model requests. Run `npm test` in CI using fixtures and fake runners.
