# AH-0190 spec: review packets

Built from `docs/plans/AH-0190-pr-review-packet.md` (planning review PASS, Grok, 2026-12-06).

## Data
- Setting `reviewPacket`: `enabled`, `allowedRepos`, `maxDiffBytes`, `maxFileBytes`, `maxFiles`, `maxPacketBytes`, `maxComments`, `maxChecksBytes`, `retryMinutes`. Defaults are in `DEFAULT_REVIEW_PACKET`.
- The job record gets `run.packet`, either `{ dir, prs: [{ url, sha }] }` or `{ disabled: true }`. It is written by `runStarted`.
- A failed copy is stored as `runFailures.why`, starting `couldn't read PR` (`PACKET_FAILURE`).

## Functions
- `src/review-packet.js`:
  - `reviewPacketSettings(config)`: validates the setting.
  - `prLinks(task)`.
  - `unreachableLinks(task)`.
  - `safeFilePath(name)`.
  - `redact(text)`.
  - `fenceUntrusted(text)`.
  - `buildReviewPacket({ task, agent, stamp, runsDir, gh, settings, allowedRepos })`: GETs only. It pins the head and base SHAs, takes the diff from `compare/{base}...{head}` (`owner:sha` for forks), and includes both check runs and commit statuses. It re-reads the head at the end, and fails closed if the head moved or anything goes wrong; on failure the folder is removed.
- `src/dispatch.js`:
  - `projectRepos(linked, folder)`: the default allowed repository.
  - A review with a PR link builds the copy after the lease and before `startJob`.
  - On failure it calls `runFailed(..., { breaker: false })`, then waits `retryMinutes` (via `packetWait` in `skipReason`).
- `src/delegate.js`:
  - Each runner has a `readScope`. Claude, Codex, Antigravity and Grok are `outside-cwd`. Muse is `cwd-only`: it runs in the copy with `--workspace`.
  - Antigravity gets `read_file(<copy>)`.
  - Grok gets `--allow Read(<copy>/**)`.
  - `reviewPrompt` names the copy, the commit and the verdict rule.
- `src/store.js`:
  - `review()` refuses a verdict on a packet job whose note doesn't name each pinned SHA (`noteNamesCommits`: a prefix of 12 or more hex characters, any case).
  - It refuses `pass` when `run.packet.disabled` is set.

## Tests
- Unit, with a fake gh:
  - Packet contents.
  - Banners and fence escaping.
  - Caps.
  - Skips: binary, symlink, too large, unsafe path, `.git`.
  - `allowedRepos`.
  - Unreachable links.
  - GETs only.
  - Pinned compare.
  - File modes.
  - Head moved.
  - Token redaction.
  - Size cap.
  - Cleanup.
  - Settings validation.
  - Prompt.
  - Runner read scope and Muse's working folder.
  - `skipReason` cooldown.
  - `projectRepos`.
- Emulator:
  - The SHA rule.
  - No pass when copies are off.
  - No review-breaker count for a failed copy.

Pruning old copies with the run logs is AH-0210.
