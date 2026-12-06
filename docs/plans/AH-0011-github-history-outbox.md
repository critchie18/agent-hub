# AH-0011 GitHub history delivery

## Goal

Deliver every eligible task history event to its linked GitHub issue, even if a sync process exits mid-post or another computer records an event with an older clock. Today, `src/sync.js` advances `github.postedThrough` before GitHub accepts the comment and uses that cursor to exclude older event IDs.

## Changes

- Persist pending delivery in Firestore by event ID and issue destination. Record new eligible events and their delivery work atomically. Include pending work in periodic sync even when a task is closed or its issue metadata is clean.
- Lease bounded batches to coordinate concurrent syncs. Put a stable batch identifier in the comment and retain the existing Hub marker to prevent import loops. Acknowledge a batch after a successful post or after finding its marker in GitHub. After a timeout or expired lease, reconcile against GitHub before retrying the same batch. Guard acknowledgment by batch, lease and destination so a stale worker cannot clear newer work.
- Reconcile existing history against available GitHub comments before retiring `postedThrough`. The legacy cursor alone cannot prove delivery. Keep events with ambiguous delivery eligible for replay, accepting possible duplicates to avoid silent omissions. Define rollout order so older sync clients cannot post alongside the new delivery path.

## Out of scope

Issue creation, issue status and label conflict handling, inbound comment approval, and the display order of task history.

## Tests

Use the Firestore emulator and a fake GitHub client to cover crashes before and after posting, ambiguous POST results, concurrent workers and expired leases, late events with older IDs, pending work on closed tasks, and legacy cursors ahead of delivered history. Verify successful retries preserve acknowledged work and Hub comments stay excluded from import. Run `npm test` and `npm run test:emulator`.
