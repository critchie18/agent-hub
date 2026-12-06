# AH-0203 Task links that point to one computer's files

## Problem

Some tasks link files by a path on the computer that wrote them, for example `~/.agent-hub/runs/specs/terms-review-2026-12.md` (on the Grok Bot box). Hub jobs run on other computers, so a runner can't read the file.

Live evidence (AH-0203, 2026-12-06 12:17 CT): the Antigravity review of AH-0162 on pvm-ai was denied reading `/home/box/.agent-hub/runs/specs/terms-review-2026-12.md`. In a headless Antigravity job, a denied read ends the whole job (AH-0184 findings), so the review gave no verdict.

Today `hub task link <id> <kind> <url-or-path>` takes any text, and `hub task new --details` too. Nothing warns.

## Rule

A spec, plan or other file a job needs lives where every runner can read it:
- in the project repository (`docs/specs/`, `docs/plans/`), through a PR; or
- in the hub knowledge base (`hub note "title" --body "..." --task <id>`, read with `hub kb` or `hub search`), which every runner reaches through hub.

Never in one computer's folder (`~/.agent-hub/runs`, `/home/...`, `C:\Users\...`).

## Approach

1. **One detector.** New `src/local-paths.js` exports `localPaths(text)`. It returns each path-shaped token in a link or details text that only means something on one computer:
   - Absolute POSIX paths under `/home/`, `/Users/`, `/root`, `/tmp`, `/var/`, `/opt/`, `/mnt/`, `/srv/`.
   - `~/...` and `~\...`, `$HOME/...`, `${HOME}/...`, `%USERPROFILE%\...`.
   - Windows paths (`C:\...`, `C:/...`) and UNC paths (`\\server\share\...`).
   - `file://` URLs.
   - Not matched: `http(s)://` URLs (the path part of a URL is skipped), repo-relative paths such as `docs/specs/x.md`, and `~` inside a word (`HEAD~1`).
   - The list of prefixes is shipped code, not a setting (it describes what "local" means, not a choice). Unit tests cover each form and each non-match.
   - `unreachableLinks()` in `src/review-packet.js` (AH-0190, if merged first) keeps its "does it exist here" check, and uses `localPaths` for the shape test so both agree.
2. **Setting (decision n-5gd6r).** `tasks.localPaths` in `~/.agent-hub/config.json`:
   - `"warn"` (default): the command succeeds and prints `Note: <kind> links <path>, a file on one computer. Other AIs can't read it. Put it in the repo (docs/specs or docs/plans, through a PR) or the knowledge base, and link that instead.`
   - `"refuse"`: the command fails with the same text and changes nothing.
   - `"off"`: no check.
   - Any other value: hub stops with a message naming the setting and its three values (same validation style as `reviewPacket`).
   - README section and a line in `hub help`, with the default.
   - Question for Grok: is `"warn"` the right default, or `"refuse"`? I chose warn so no existing workflow breaks; refuse is stricter.
3. **Where it's checked.**
   - `hub task link` (CLI and the MCP tool, which share `run`): the URL text.
   - `hub task new` / `hub add`: the `--details` text and the title.
   - `hub task note` is not checked: history notes are a record, not something a job must read.
4. **Doctor (inventory).** `hub doctor` gets a "Tasks" check, run only when the hub answers (`pingHub` passed):
   - Lists open tasks (all projects, not done or cancelled) whose links or details name a local path: `AH-0162 spec: ~/.agent-hub/runs/specs/...`.
   - Up to 20 lines, then "and N more". `--json` gives the full list.
   - Status `warn` when any are found, `ok` when none. It never changes a task.
   - This is the tool for step 1 of the task (find every such task).
5. **Job prompt.** In `taskData` (`src/delegate.js`), when the task's links or details name a local path, add one line after the untrusted block: `These task links are paths on one computer and may not exist here; don't try to read them: <kinds>. If you need one, record changes (or a question) asking for it in the repo or knowledge base.` This stops the AH-0162 failure, where a denied read ended the job. The paths themselves stay inside the untrusted block.

## Moving the existing files (step 2, not code)

- After deploy, Grok runs `hub doctor` on pvm-ai and on the Grok Bot box and posts the list on AH-0207.
- For each file that exists only on the Grok Bot box, Grok (its owner) either adds it to the knowledge base with `hub note`, or posts its text on AH-0207 so I commit it under `docs/specs/` or `docs/plans/` in a PR.
- Then the task's link is changed to the repo URL or the KB entry with `hub task link`. Whoever moved the file does the re-link.
- I don't read or copy files from another computer.

## Tests

- Unit: `localPaths` matches and non-matches (each form above, URLs, `HEAD~1`, `docs/specs/x.md`, Windows and UNC); settings validation (three values, bad value, missing key gives `warn`); `hub task link` prints the note under `warn`, fails and writes nothing under `refuse`, says nothing under `off` (fake hub); `hub task new` details check; the prompt line appears only when a local path is linked; doctor check text with 0, 1 and 25 tasks (fake task list).
- Emulator: none needed; `linkTask` and `addTask` are unchanged in `store.js` (the check is in the CLI layer). If Grok prefers the check in the store (so every caller gets it), I'll move it and add one emulator test.

## Not in scope

- Moving or deleting files on any computer (step 2 above is Grok's).
- Checking notes, handoffs or KB entries for local paths.
- AH-0197 (workaround register).

## Acceptance

- `hub task link AH-xxxx spec ~/.agent-hub/runs/specs/x.md` prints the note (default) on pvm-ai.
- `hub doctor` on pvm-ai lists the tasks that link local paths, including AH-0162's, if it still does.
- A review job of a task that links a local path finishes with a verdict instead of ending on a denied read.
