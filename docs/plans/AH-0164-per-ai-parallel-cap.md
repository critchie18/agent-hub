# AH-0164 — Cap concurrent Agent Hub runs per AI

## Goal

Make the per-AI limit for Hub-started sessions explicit on each computer, across projects. Today dispatch derives a one-job limit from live task leases. This plan covers F2 in AH-0162, whose terms review will live at `docs/research/terms-review-2026-12.md`.

## Changes

- Read `agents.<ai>.maxParallel` from `~/.agent-hub/config.json`. Accept integers `1` and `2`. Missing values default to `1`. Invalid values use `1` and surface a configuration diagnostic. Show the effective cap in `hub agents` text and JSON, and document it in `hub help`, the README and the AH-0013 spec.
- Use one capacity check and reserve a slot before spawning under the per-computer dispatch lock. Apply it to work, rework, review, daemon ticks and CLI/MCP `hub ask`. A directed ask at capacity stays queued and identifies the runner and cap. Keep global `maxJobs`, folder write locks and existing runner eligibility checks in force. Require AH-0161’s future Muse lane and any Hub-started subagent or worktree launch to use the same reservation even if its lane has separate scheduling rules.
- Count pending launches and live processes so a task phase change, completion or expired lease cannot free a slot while its runner is still active. Reconcile existing live leases on upgrade, recover reservations after failed starts and process exits, and guard lease updates against stale run identities. Update MCP’s GitHub-mode lookup to use the delegated session’s run identity and retain its mode after lease clearance. An ambiguous lookup must never grant broader GitHub permissions.

## Out of scope

AH-0161 owns the Muse lane itself. The other AH-0162 children own usage-limit handling, vendor runner settings, credential handling and merge policy. The cap covers sessions Hub launches, including Hub-managed fan-out. Manually started sessions and vendor-internal concurrency outside Hub’s control stay outside the accounting.

## Verification

- With temporary config and fake runners, cover defaults, valid and malformed settings, the text and JSON output, two allowed runs and a blocked third across projects, and independent limits for different agents. Check that global and folder limits still apply and that a directed CLI/MCP ask waits for its runner and resumes when capacity frees up.
- Exercise concurrent dispatch and child launch attempts, a live process after lease clearance or expiry, restart and upgrade recovery, spawn failure, and slot reuse after exit. Test distinct GitHub modes for concurrent same-agent sessions in one project, including missing run identity. Run `npm test` and the Firestore emulator suite through existing CI without vendor sign-ins.
