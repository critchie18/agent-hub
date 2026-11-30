# AH-0016 · See whether AI jobs are moving

## Goal

See which hub-launched jobs are still alive, when each last wrote to its log, and why it ended. Make the same status available from a phone without starting jobs or requiring a terminal.

## Changes

- Track each attempt by a unique run ID in Firestore, linked to its project, task, AI, kind and runner. Keep these records independent of the task's scheduling lease so a fast retry, task transition or cleared lease preserves the previous attempt. Have a detached local supervisor publish the start, heartbeat, log modification time and final outcome, including launch errors and exits. Record exit code or signal when available and distinguish advancing the task from exiting without progress. Reconcile interrupted attempts when the runner returns and match updates to the attempt ID. Keep recent history bounded. Accept existing leases that lack telemetry and show the information available.
- Add read-only `hub jobs` and one summary line per job in `hub status` for the current project. Show active attempts and recent ended attempts with AI, task, kind, start time, last log write and state. Use a 30-second heartbeat, a 5-minute quiet threshold, and a 2-minute heartbeat freshness window as initial defaults. A fresh heartbeat and recent log writes mean **running**. A fresh heartbeat and no writes for five minutes since launch or the last write mean **quiet**. An observed exit or confirmed missing process means **ended**. Show **starting** during launch and **unknown** with the last report time when the runner cannot confirm liveness. For ended jobs show the reason and a bounded tail of the local log under the summary in both commands, with an explicit message when the log cannot be read. Both commands only read and must leave dispatch, claims and failure counts alone.
- Use a mobile-friendly, read-only Jobs page on the existing Cloud Run hub as the primary phone view. Read the same Firestore records and show the last report time and the task's existing stopped reason, including the two-consecutive-failed-runs limit. Use the existing passcode verification and rate limits, with an expiring, revocable browser session. Require authentication for the page and its data, including direct requests, and disable caching of private responses. Publish job metadata and bounded outcome codes. Keep log text, command lines and local paths on the runner.
- Add a read-only `hub_jobs` MCP tool returning the same project-scoped summary so the user can ask from their Claude Remote Control session. This fits the existing workflow when that session is online. The Jobs page also works with the session closed and can show the last report when the runner is offline. [Claude Code Remote Control](https://code.claude.com/docs/en/remote-control#limitations)

## Out of scope

Push notifications, new accounts or services, browser job controls, full log uploads, and scheduling or retry policy changes. Claude's push notifications depend on an active Remote Control session and its notification settings. Reliable alerts for a task stopping or a second consecutive failure would need event delivery and deduplication. The Jobs page and Claude query surface those stops on demand. [Claude Code mobile push notifications](https://code.claude.com/docs/en/remote-control#mobile-push-notifications)

## Tests

- Use a fake clock and child process to cover launch, log writes, quiet jobs, clean and failed exits, missing logs, stale heartbeats and runner recovery. Cover old leases and overlapping attempts, including an old attempt exiting after a retry starts and a lease cleared while its child is still alive.
- Verify with the Firestore emulator and CLI/MCP fixtures that job history survives task transitions, the three read surfaces agree on state, and repeated reads start no jobs and mutate no task or run data. Reproduce two jobs ending while their task claims still look recent.
- On a phone, sign in and check running, quiet, ended and offline status with no terminal. Verify unauthorized requests, expired and revoked sessions, project filtering, and that log text and local paths never appear in online responses. Ask for jobs in Claude Remote Control and compare the answer with the browser view.
