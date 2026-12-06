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

Review changes from Grok's plan review of beb2ebf are marked (R1) to (R4).

1. **One detector.** New `src/local-paths.js` exports `localPaths(text, { ignore })`. It returns each path-shaped token that only means something on one computer:
   - Absolute POSIX paths under `/home/`, `/Users/`, `/root`, `/tmp`, `/var/`, `/opt/`, `/mnt/`, `/srv/`.
   - `~/...` and `~\...`, `$HOME/...`, `${HOME}/...`, `%USERPROFILE%\...`.
   - Windows paths (`C:\...`, `C:/...`) and UNC paths (`\\server\share\...`).
   - `file://` URLs.
   - Not matched: `http(s)://` URLs (the path part of a URL is skipped), repo-relative paths such as `docs/specs/x.md`, and `~` inside a word (`HEAD~1`).
   - The list of prefixes is shipped code, not a setting: it describes what "local" means, not a choice. What to ignore is a setting (item 2).
   - `unreachableLinks()` in `src/review-packet.js` (AH-0190) keeps its "does it exist here" check and uses `localPaths` for the shape test, so both agree.
2. **Two modes of text (R2).**
   - **Links** are checked whole: a link value is one path or URL.
   - **Title, details, notes and handoff next-steps** are prose. Inline code (`` `...` ``) and code fences (```` ``` ````) are skipped, so command examples and settings references written as code don't count.
3. **Settings (decision n-5gd6r), in `~/.agent-hub/config.json`:**
   - `tasks.localPaths`: `"warn"` (default), `"refuse"` or `"off"` (R1, Q1).
     - `warn`: the write succeeds and the result carries `Note: <where> names <path>, a file on one computer. Other AIs can't read it. Put it in the repo (docs/specs or docs/plans, through a PR) or the knowledge base, and link that instead.`
     - `refuse`: the write fails with the same text and changes nothing.
     - `off`: no check.
   - `tasks.localPathsIgnore` (R2): a list of paths that are fine to name, default `["~/.agent-hub/config.json"]`.
     - Before comparing, a found path's home part is written as `~` (`$HOME`, `${HOME}`, `%USERPROFILE%`, `/home/<name>`, `/Users/<name>`, `/root`, `C:\Users\<name>`), and `\` becomes `/`.
     - An entry matches that exact path; an entry ending in `/` matches everything under it.
     - Setting your own list replaces the default (as other list settings do); the README says to keep `~/.agent-hub/config.json` in it.
   - Any other value or type: hub stops with a message naming the setting and its allowed values (same style as `reviewPacket`).
   - README section and a line in `hub help`, with the defaults.
4. **Where it's checked: in `store.js`, so every writer gets it (R1, Q2).** Every way in reaches these four methods: the CLI, the local MCP server and the online hub's remote MCP (both run the CLI's `run`), `hub ask` / `hub_ask`, and GitHub issue import (`sync.js`, which calls `addTask` directly).
   - `addTask` (title, details): `hub add`, `hub task new`, `hub ask`, GitHub import.
   - `linkTask` (the link).
   - `addTaskNote` (the note) (R3).
   - `handoff` (the next-step text) (R3).
   - Each method takes a `localPaths` option, read from the settings by default, and returns `localPathWarnings` (a list of note texts) on its result. `emitTask` in the CLI prints them as `Note:` lines, so the CLI and both MCP servers show them.
   - Under `refuse`, only `addTask` and `linkTask` refuse. Notes and handoffs only ever warn (R3): they record what happened.
   - GitHub import never refuses (R1): `sync.js` passes `localPaths: 'warn'` whatever the setting, and doctor lists the task.
5. **Doctor (inventory, R3 and R4).** `hub doctor` gets a "Task files" check, run only when the hub answers (`pingHub` passed). It never changes a task.
   - It reads open tasks in every project (not done or cancelled), and for each its history notes and last handoff.
   - **Linked** (needs action): a link whose value is a local path. One line each: `AH-0162 spec: ~/.agent-hub/runs/specs/...`.
   - **Mentioned** (for information): a local path in the title, details, a history note or a handoff's next step. One line each, naming where: `AH-0095 note (2026-11-30, grok-bot): /home/box/.agent-hub/runs/specs/...`.
   - Ignored paths and code spans are skipped, as in item 2.
   - Each list shows up to 20 lines, then "and N more". `--json` gives both lists in full.
   - Status `warn` when anything is linked, `ok` otherwise (mentions alone are information).
   - This is the tool for step 1 of the task (find every such task). It reads one history list per open task, once per doctor run.
6. **Job prompt.** In `taskData` (`src/delegate.js`), when the task's links, details or last handoff name a local path, add one line after the untrusted block: `Some of this task's links or text name files on one computer, which may not exist here; don't try to read them: <where>. If you need one, record changes (or a question) asking for it in the repo or knowledge base.` This stops the AH-0162 failure, where a denied read ended the job. The paths themselves stay inside the untrusted block.

## Moving the existing files (step 2, not code)

- After deploy, Grok runs `hub doctor` on pvm-ai and on the Grok Bot box and posts the list on AH-0207.
- For each file that exists only on the Grok Bot box, Grok (its owner) either adds it to the knowledge base with `hub note`, or posts its text on AH-0207 so I commit it under `docs/specs/` or `docs/plans/` in a PR.
- Then the task's link is changed to the repo URL or the KB entry with `hub task link`. Whoever moved the file does the re-link.
- I don't read or copy files from another computer.

## Tests

- Unit:
  - `localPaths`: each form above matches; URLs, `HEAD~1`, `docs/specs/x.md` don't; inline code and fences are skipped in prose mode but not in link mode; ignore entries (exact, folder `/`, and the home forms `$HOME`, `/home/<name>`, `C:\Users\<name>` of `~/.agent-hub/config.json`).
  - Settings validation: three modes, bad mode, bad ignore list, missing keys give the defaults.
  - The prompt line appears only when a local path is named, and names where.
  - Doctor check text: nothing found; 1 linked and 1 mentioned; 25 linked (the "and N more" line); `--json` lists all.
  - MCP path (R1): `hub_task_link` through `serveMcp` with a fake hub returns a result whose text holds the `Note:` line; `hub_ask` likewise for local-path details.
- Emulator (`test/firestore.test.js`):
  - `addTask` and `linkTask` under `warn` (write happens, warnings returned), `refuse` (throws, nothing written) and `off` (no warnings).
  - `addTaskNote` and `handoff` warn under `refuse` and still write.
  - GitHub-import style `addTask({ localPaths: 'warn' })` under a `refuse` setting writes and warns.
  - The doctor's task read returns linked and mentioned entries from links, details, a note and a handoff.

## Not in scope

- Moving or deleting files on any computer (step 2 above is Grok's).
- Checking KB entries for local paths.
- AH-0197 (workaround register).

## Acceptance

- `hub task link AH-xxxx spec ~/.agent-hub/runs/specs/x.md` prints the note (default) on pvm-ai.
- `hub doctor` on pvm-ai lists the tasks that link local paths, including AH-0162's, if it still does.
- A review job of a task that links a local path finishes with a verdict instead of ending on a denied read.
