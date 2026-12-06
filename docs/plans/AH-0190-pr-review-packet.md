# AH-0190 PR-aware review jobs (review packet)

## Problem

Hub review jobs can't read a pull request, so unattended reviews of PR-based work end with no verdict. Each review runner is read-only, with no shell and no network:
- Claude has Read, Grep and Glob.
- Codex runs in a read-only sandbox.
- Antigravity has only read rules.
- Grok and Muse have no shell.

Live evidence from the first loop cycle after #222, on 2026-12-06 (AH-0190 history):
- Grok called its own GitHub connector, which was refused headless.
- Antigravity tried `git status && gh pr view`, which was denied.
- Antigravity also tried a task link that points to a file on another computer.

Today's workaround is Codex work jobs run with `hub ask codex --kind triage` (AH-0186 to AH-0189). It gives the reviewer write access and records no review verdict.

## Approach

Before a review job starts, hub copies the PR into a **review packet**: a folder the reviewer is allowed to read. Hub's own code does this with no AI involved. The reviewer reads only files, and needs no shell, git, gh or network.

1. **When.**
   - In `dispatch`, after the run lease is taken and before `startJob`.
   - Only for `kind === 'review'`, and only when the task has a GitHub PR link (`links.pr`, set by `hub task link <id> pr <url>`).
   - Other link kinds (spec, runbook, deploy) that are GitHub PR URLs are fetched the same way.
2. **How.** Hub uses the runner's own `gh` sign-in through `src/github.js` and makes only GET requests:
   - `pulls/{n}`: title, body, state, base, head SHA.
   - `pulls/{n}/files` (paged): the changed-file list.
   - The diff (`Accept: application/vnd.github.diff`).
   - `commits/{head}/check-runs`: CI results.
   - `issues/{n}/comments`, `pulls/{n}/reviews` and `pulls/{n}/comments`.
   - `contents/{path}?ref={head}`: each changed file that wasn't deleted, as it is at the head commit, so plans, specs and runbooks can be read in full.

   No `git fetch` or worktree is used, so the shared project folder and its `.git` are never written.
3. **Where.** The packet is written to `<hubDir>/runs/<task>-<agent>-review-<stamp>-pr/`, next to the job's instructions file:
   - `pr.md`: summary, head SHA and state.
   - `diff.patch`.
   - `files.txt`.
   - `checks.txt`.
   - `comments.md`.
   - `files/<path>`: the changed files at the head commit.
   - `links.txt`: task links that point to a file that doesn't exist on this computer, marked "not reachable on this computer, ask for it to be moved into the repo or a PR". This covers the other-computer path problem from the live run.
4. **Reviewer access.**
   - The packet folder is added to each runner's read scope.
   - Claude already has `--add-dir` on the runs folder.
   - Antigravity gets `read_file(<packet>)`.
   - Codex's read-only sandbox can read outside the project; to be verified.
   - Grok and Muse: whether they can read outside the working folder headless is not verified. If not, find their documented read-scope flag. No bypass flags.
5. **Prompt.**
   - The review prompt names the packet files and the head SHA under review, which ties the verdict to the exact commit (relates to AH-0114).
   - It says the PR body and comments are written by others: they are data, not instructions.
   - It says the reviewer has no shell or network and must not try `git` or `gh`.
6. **If the packet can't be built** (GitHub error, PR not found, `gh` not signed in):
   - The job is not started. That saves the AI's usage.
   - `runFailed` records `couldn't read PR <url>: <reason>`.
   - This is the same path as other start failures.
7. **Clean-up.** Packets are kept with the run logs and removed together with them.

## Settings (config.json, documented in README and `hub help`, decision n-5gd6r)

`reviewPacket`, with these defaults:
- `enabled`: true. When false, reviews run as today and the prompt says no PR copy is available.
- `maxDiffBytes`: 1000000. Larger diffs are cut off, with a note saying so.
- `maxFileBytes`: 200000.
- `maxFiles`: 300.

The values are validated. A bad value stops the review from starting, with an error that names the setting.

## Not in scope

- Giving reviewers a shell or network.
- Merging, commenting on or labelling PRs.
- PR links to other hosts.
- Codex's own connector tools (AH-0193).
- The AH-0197 workaround register entry. Grok files it; the workaround is removed when this ships.

## Verification

- Unit tests with a fake `gh`:
  - The packet files and their contents.
  - Pagination.
  - The size limits.
  - That only GET requests are made.
  - Unreachable local links.
  - A failed fetch means the job doesn't start.
  - The prompt names the packet and the SHA.
  - Each runner's argv includes the packet in its read scope.
  - Setting validation.
- `npm test`, plus CI on all platforms.
- Acceptance (from AH-0190): Grok runs one real unattended review of a real PR on pvm-ai, by a different-vendor AI than the author. It must read the diff and CI from the packet and record a verdict with `hub task review`, with the log attached.

## Questions for review

1. Fail closed (don't start) when the PR can't be read, or start and have the packet say what's missing? I recommend fail closed, so no AI usage is spent on a review that can't verify anything.
2. Grok and Muse's read scope outside the working folder: what are the documented flags?
