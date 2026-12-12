# GH-355 (AH-0281): no wasted or repeated runs

Issue #355 (`AH-0281`), building on the workflows work (`GH-349` to `GH-352`) on `main`.

## Goal

Never spend an AI's subscription usage on a review nobody needs, never have two AIs review the same commit, and never repeat or miss GitHub work across restarts or long pauses:

1. **Check the pull request right before a review starts.** Before spawning a review job on a task with a linked GitHub pull request, re-read the PR from GitHub:
   - If the PR was **merged** or **closed**, drop the queued review instead of running an AI on it, and show the reason in `hub status`.
   - If **new commits** arrived since the review was queued, re-queue the review for the new commit instead of reviewing old code, and show the reason in `hub status`.
   - If the PR's head commit was **already reviewed** for that step on this task, skip starting another review of that exact commit and show why in `hub status`.
2. **Mark a review done only after it has posted.** A review counts as done only once its verdict is recorded in the hub and, where it posts to a GitHub pull request, the review comment is confirmed on the PR:
   - While a review job is running or its verdict is waiting to post to GitHub, no second AI picks the task up as "not done".
   - If the review job ends early (before recording a verdict) or posting the comment to the PR fails, the review stays open and is retried once (`review.retries`, default `1`) by the **same AI** (retrying an unposted saved verdict posts it without re-running the LLM on the same commit). After the retry limit is reached, automatic dispatch stops on the task and shows the reason in `hub status`.
3. **Resume from saved bookmarks, not a time window.** GitHub sync loops save where they stopped using GitHub's own item cursors rather than a local-clock lookback window (`OVERLAP_MS`):
   - **Issues (`projects/<project>.github.bookmarks.issues`)**: resumes from the last handled issue's GitHub `updated_at` timestamp and per-timestamp item fingerprint, advancing in ascending `updated_at` order as items complete and importing `(repo, issue)` idempotently.
   - **Issue comments (`tasks/<id>.github.commentsThrough` + `commentsBookmarkAt`)**: resumes from each task's own last handled comment timestamp and integer comment ID (`id > commentsThrough`), including when an existing issue is bound.
   - **Linked pull requests (`tasks/<id>.prBookmark`)**: tracks each task's last seen PR head SHA, state, `updated_at` and latest review ID so restarts or two-day pauses neither repeat unchanged PR work nor miss pushes, merges, closures or reviews.

## Settings (shared, with built-in help)

Every tunable behavior is a shared setting in `settings/shared` (`hub config help|list|get|set|unset` and `hub_settings_*` MCP tools):

- `review.checkPrBeforeStart` (boolean, default `true`): check a task's linked GitHub PR right before starting a review job, dropping reviews of merged/closed PRs, re-queuing when new commits arrive, and skipping commits already reviewed.
- `review.postToPr` (boolean, default `true`): post hub review verdicts on a task's linked GitHub PR as a PR comment and mark the review done only once the comment is on the PR.
- `review.retries` (integer `0` to `5`, default `1`): how many times an interrupted or unposted review is retried by the same AI before stopping for the user.

## Files to change (avoiding PR #381 conflicts)

Open PR #381 (`GH-353`) edits `src/reports.js`, `src/commands.js`, `src/daemon.js`, `src/delegate.js`, `src/mcp.js`, `README.md`, `docs/commands.md`, `docs/rules.md`, `docs/compliance/vendor-terms-log.md`, and hunks in `src/settings.js`, `src/store.js`, `src/cli.js`, `docs/settings.md`, `test/unit.test.js`, and `test/firestore.test.js`. We keep new logic in a dedicated module and in files PR #381 does not touch, and place necessary hooks away from PR #381's line ranges:

- `src/review-runs.js` *(new)*: shared `review.checkPrBeforeStart`, `review.postToPr`, `review.retries` parsing/defaults; pre-review PR check (merged, closed, new commits, already-reviewed commit); PR comment formatting and idempotent posting; GitHub sync bookmark helpers for issues, comments and linked PRs.
- `src/dispatch.js`: check linked PRs before starting a review job (dropping or re-queuing without counting failed runs); retry pending PR comment posts once without re-running the AI; keep early-exit review retries on the same AI and block second AIs while a review is in flight or awaiting retry; mirror in `explainQueue`.
- `src/review-packet.js`: accept optional pre-checked PR metadata from the pre-review check and report mid-copy head moves cleanly so dispatch re-queues for the new head commit instead of counting a failed run.
- `src/sync.js`: replace `OVERLAP_MS` time-window lookback with saved issue, comment and PR bookmarks; retry pending PR review comment posts during sync; make issue imports idempotent across mid-sync restarts.
- `src/config.js`: thread `review.retries` into `reviewLimits` alongside legacy `maxRetries`.
- `src/workflow.js`: recognize `checkPrBeforeStart`, `postToPr`, `retries` in `reviewSettings`.
- `src/store.js`: record queued PR commits on review requests (`reviewQueue`), store `reviewedCommits`, add `dropQueuedReview`, `requeueReviewForCommit`, `stageReview`, `completePendingReview`, `failPendingReviewPost`, pin review retries to the same AI in `runFailed` / `pickNext` / `claim`, and surface dropped/unposted review stop reasons in `taskStopReason`.
- `src/cli.js`: two-stage `hub task review` when posting to a linked GitHub PR (`stageReview` -> post PR comment -> `completePendingReview`, or `failPendingReviewPost` on error); capture queued PR head SHAs on review transitions when GitHub is available; show dropped, re-queued and pending-post review reasons in `hub status` (`fmtTask` and `status` output).
- `src/settings.js` & `docs/settings.md`: register `review.checkPrBeforeStart`, `review.postToPr`, `review.retries` with full built-in help and documentation.
- `test/unit.test.js` & `test/firestore.test.js`: unit and end-to-end Firestore emulator tests covering every case.

## Vendor terms

Read `AGENTS.md` and `docs/compliance/vendor-terms-log.md`. Nothing changes in how any AI CLI is run, signed in, or billed: no API keys, no paid or overage usage, and PR review comments use the operator's existing `gh` sign-in as plain issue/PR comments (never GitHub PR approvals or merges). Every change strictly reduces wasted AI runs, so no vendor-terms log entry is needed.

## How we will test it

1. **Pre-review PR checks** (`unit.test.js` & `firestore.test.js`):
   - Queued review whose PR is merged before dispatch -> dropped (not run), 0 failed runs, reason shown in `hub status`.
   - Queued review whose PR is closed before dispatch -> dropped (not run), 0 failed runs, reason shown in `hub status`.
   - Queued review whose PR gets a new commit before dispatch (and mid-packet copy) -> re-queued for the new commit instead of running on old code, reason shown in `hub status`, then runs once on the new commit.
   - Commit already reviewed on the task -> never reviewed a second time.
2. **Post-confirmed review completion & single retry by the same AI** (`unit.test.js` & `firestore.test.js`):
   - Review comment post to GitHub PR fails -> review stays open (task does not move on), second AI cannot claim or dispatch it, retried once without re-running the LLM on that commit, marked done once posted (or parked in `hub status` if the retry also fails).
   - Review job ends early before recording a verdict -> review stays open, retried once by the **same AI** (never picked up by a second AI), stops after `review.retries`.
3. **Saved bookmarks across restarts and 2-day pauses** (`unit.test.js` & `firestore.test.js`):
   - Immediate restart, mid-pass failure, and a 2-day (48h+) pause with new issues, closures, bound-issue comments, new comments and PR updates neither repeat handled items nor skip any item.
4. **Settings & full test suite**:
   - Validate `hub config help|list|get|set|unset` and `hub_settings_*` for `review.checkPrBeforeStart`, `review.postToPr`, `review.retries`.
   - Run `npm test` and the full Firestore emulator test suite (`test/unit.test.js`, `test/guard.test.js`, `test/firestore.test.js`, `test/installers-*.test.js`) until everything passes.
