# AH-0008 · Keep newer task changes pending after a GitHub push

## Goal

Keep a local task change queued until GitHub has received it. If an older push overlaps marking a task done, the next sync should close the issue and leave the task done.

## Changes

- Record a GitHub sync revision atomically with local changes that affect the issue. Cover the immediate CLI push and the online hub's deferred sync. Treat tasks without a revision as version zero so existing tasks can sync without a migration.
- Capture the revision represented by the outgoing push. In the final Firestore transaction, clear `githubDirty` only if that revision and the issue being synced are still current. If an older push may have written stale issue state after a newer push completed, mark the task dirty again. Preserve pending priority changes and keep GitHub requests outside the transaction.
- Keep the dirty check effective when applying a GitHub close or reopen so stale issue state cannot overwrite a local change queued after the pull began.

## Out of scope

Changes to issue creation, history comment delivery, maintainer permissions, and sync scheduling.

## Tests

Use the Firestore emulator and FakeGitHub to pause an older push, finish the task, and verify that the stale push leaves the change pending. Also let the newer push finish first and verify that a late stale write queues reconciliation again. Run the next full sync and verify that the issue closes, the task stays done, and the dirty flag clears. Cover a local change arriving during a pull, successful sync of a task without a revision, and the existing priority overlap and retry behavior. Run the logic and Firestore suites.
