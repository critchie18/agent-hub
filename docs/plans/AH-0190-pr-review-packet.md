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
   - Other link kinds that are GitHub PR URLs are fetched the same way.
2. **Which PRs (review change 1).**
   - Only `github.com` PRs in a repository on `reviewPacket.allowedRepos` are fetched. The default is the project's own `origin` remote.
   - Any other PR link is refused, and listed in `links.txt` as not fetched. This stops a task link from pulling another (private) repository's code into a reviewer.
3. **How.** Hub uses the runner's own `gh` sign-in through `src/github.js` and makes only GET requests.
   - **Pin the commit:** read the head SHA first.
   - `compare/{base}...{head}`: the diff for exactly that SHA.
   - `pulls/{n}/files` (paged): the changed-file list.
   - `commits/{head}/check-runs`: CI results for that SHA.
   - Issue comments, reviews and review comments.
   - `contents/{path}?ref={head}`: each changed file that wasn't deleted, as it is at the head commit.
   - **Check the commit again:** read the head SHA again at the end. If it moved, the packet is discarded and the review fails closed (review change 4, AH-0114).
   - No `git fetch` or worktree is used, so the shared project folder and its `.git` are never written.
4. **Where and how it's written (review changes 2 and 3).**
   - The packet folder is `<hubDir>/runs/<task>-<agent>-review-<stamp>-pr/`. It is mode 0700, and its files are 0600, each created exclusively.
   - At the packet root:
     - `pr.md`: summary, head SHA and state.
     - `diff.patch`.
     - `files.txt`.
     - `checks.txt`.
     - `comments.md`.
     - `links.txt`: PR links that were not fetched, and task links that point to a file not on this computer ("not reachable on this computer, ask for it to be moved into the repo or a PR").
   - Changed files go only under `files/`. A path is refused if it contains `..`, is absolute, or is inside `.git`. Symlinks, submodules and binary files are skipped and listed.
   - Nothing at the packet root is named like an agent instruction file (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) or an agent settings folder (`.claude`, `.grok`, `.muse`, `.agents`).
   - The title and body in `pr.md`, and all of `comments.md`, `checks.txt`, `diff.patch` and `files/*`, are fenced as untrusted. Each starts with a banner saying it is data, not instructions. Fence markers inside the text are escaped, as `taskData` does.
5. **Size limits (review change 5).** These caps each add a truncation note when hit:
   - diff bytes;
   - bytes per file;
   - number of files;
   - total packet bytes;
   - number of comments;
   - size of the checks list.
6. **Secrets (review change 6).** The gh token and request headers never reach the packet, the run log or the `runFailed` text. A test checks this with a fake token.
7. **Reviewer access (review change 7).** Each runner gets a `readScope` field (`outside-cwd` or `cwd-only`), kept with its runner definition, so it can move into the AH-0193 runner profile.
   - Claude (`outside-cwd`): `--add-dir` on the runs folder already covers the packet.
   - Codex (`outside-cwd`): the read-only sandbox limits writes and network, not reads. Grok verified this live with codex 0.174.0.
   - Antigravity (`outside-cwd`): `read_file(<packet>)`, which is recursive per the docs.
   - Grok (`outside-cwd`): add `--allow Read(<packet>/**)` for clarity. Grok 2.0.13 reads outside the working folder with hub's review flags. Don't use `--add-dir`: headless it fails with "not trusted". Grok's reads aren't confined by allow rules; that is AH-0208.
   - Muse (`cwd-only`): runs in the packet folder (`--workspace <packet>`). Its file tools are confined to that one root. Not live-tested; Muse is triage and research only.
8. **Prompt.**
   - It names the packet files and the head SHA under review.
   - It says the reviewer has no shell or network and must not try `git` or `gh`.
   - It says the verdict note must name the head SHA. Hub accepts a review verdict on a packet job only if its note contains that SHA, which is stored in the job record (review change 4).
9. **If the packet can't be built** (GitHub error, PR not found, `gh` not signed in, PR not in `allowedRepos`, or head moved):
   - The job is not started.
   - `runFailed` records `couldn't read PR <url>: <reason>`.
   - A retry cooldown (`reviewPacket.retryMinutes`) stops the loop from dispatching the same failing review every tick.
10. **When `enabled` is false (review change 8).** Reviews run as today, but the prompt says the PR can't be verified, so the review can't pass.
11. **Retention (review change 5).** Packets hold private code. They are kept with the run logs; pruning both is AH-0210. The README says so.

## Settings (config.json, documented in README and `hub help`, decision n-5gd6r)

`reviewPacket`, with these defaults:
- `enabled`: true.
- `allowedRepos`: the project's `origin` repository.
- `maxDiffBytes`: 1000000.
- `maxFileBytes`: 200000.
- `maxFiles`: 300.
- `maxPacketBytes`: 5000000.
- `maxComments`: 200.
- `maxChecksBytes`: 200000.
- `retryMinutes`: 30.

The values are validated. A bad value stops the review from starting, with an error that names the setting.

## Not in scope

- Giving reviewers a shell or network.
- Merging, commenting on or labelling PRs.
- PR links to other hosts.
- Codex's own connector tools (AH-0193).
- Confining Grok's reads with deny rules (AH-0208), and the Codex approval banner (AH-0209).
- The AH-0197 workaround register entry. Grok files it; the workaround is removed when this ships.

## Verification

- Unit tests with a fake `gh`:
  - The packet files and their untrusted banners and escaping.
  - Pagination.
  - Every size limit.
  - That only GET requests are made.
  - `allowedRepos` refusal.
  - Path refusals (`..`, absolute, `.git`), and symlink and binary skips.
  - File modes.
  - A head that moved means fail closed.
  - Unreachable local links.
  - A failed fetch means the job doesn't start, and the retry cooldown.
  - A fake token never appears in the packet, log or failure text.
  - The prompt names the packet and the SHA.
  - A verdict without the SHA is refused.
  - Each runner's read scope.
  - Setting validation.
- `npm test`, plus CI on all platforms.
- Acceptance (from AH-0190): Grok runs one real unattended review of a real PR on pvm-ai, by a different-vendor AI than the author. It must read the diff and CI from the packet and record a verdict naming the head SHA with `hub task review`, with the log attached.
