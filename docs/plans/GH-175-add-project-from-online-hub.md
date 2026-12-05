# GH-175 · Add a project from the online hub

Draft plan for [issue #175](https://github.com/critchie18/agent-hub/issues/175). The hub will give this an AH id when it imports the issue; rename the file then. Draft status: not reviewed by another AI yet.

## Goal

Let the user add another dev project from the online hub, with no shell on the runner. They name an `owner/repo`, a runner clones it, registers it, and starts working on it only after the user approves. Nothing about running AI jobs moves into the online hub: it still only reads and writes records.

Scope check against the planning rule: this is about how work reaches the runners that dispatch jobs, so it is inside the hub's scope.

## What exists today (checked in the code)

- A project is a Firestore document `projects/{name}`. Its fields include `loop`, `gates`, `reviewers` and `github.repo` (`src/store.js`, `setLoop`, `getProject`).
- The name comes from the repo's top folder name (`src/project.js`).
- A runner starts a task only if its local `config.json` maps that project to a folder (`projectFolders`, filled in by `rememberFolder` in `src/cli.js`). Otherwise dispatch skips it (`src/dispatch.js`, line 31).
- The online hub runs with `HUB_CLOUD=1`. It exposes tools in `src/mcp.js` and starts no jobs. It has no tool to add or link a project, or to turn the loop on.
- The only `git clone` in the code is `hub export setup`.
- The daemon's `tick()` in `src/daemon.js` syncs GitHub for local projects, then dispatches.
- Firestore rules deny every browser and app request. Only the hub, signed in as the owner or with the online hub's service identity, can read or write.
- AH-0016 already defines the pattern needed here: requests recorded in Firestore by the online hub, claimed atomically by a runner, handled idempotently, and expired. Reuse that pattern and its helpers when AH-0016 lands. If it has not landed, build the small shared piece here and let AH-0016 reuse it.

## Changes

The project record says which repo a project uses and whether it is approved. Every runner then makes sure it has that repo. This is a desired state, not a one-time request one runner handles. A one-time request would leave a replacement or second runner without the project, which breaks the move-to-a-new-VM goal in #174.

- **Project record.** Add to `projects/{name}`: `repo` (`owner/name`), `addedBy` (the app name from sign-in) and `addedAt`, `approvedBy` and `approvedAt`, and `removed`. The project name is `normalizeName(repo name)`, which lowercases and strips characters, so `My_Repo` becomes `my-repo`. Reject the add if a different repo already has that normalized name. Validate the repo with the existing `^[\w.-]+/[\w.-]+$` check and also reject `.` and `..` segments.
- **Commands and tools.** Add `hub project add <owner/repo>`, `hub project list`, `hub project approve <name>` and `hub project remove <name>`, and matching online-hub tools `hub_project_add`, `hub_project_list`, `hub_project_approve` and `hub_project_remove`. In the online hub (`HUB_CLOUD=1`) these only write records. Nothing there clones or starts a job.
- **Approval before anything touches a runner.** A newly added project waits for `hub project approve`. Approval records who and when, and turns `loop` on. No runner clones an unapproved project, so a bad add costs nothing on a runner.
- **Runner step.** At the start of each daemon pass, before GitHub sync and dispatch, each runner lists approved, not-removed projects that have a `repo` but no local folder. For each project whose owner is on its local allowed-owners list, it clones the repo, then records the folder in local `projectFolders`. Owners not on the list are skipped and shown in `hub project list` as "not allowed on <runner>". It never fails silently. A small per-runner status entry on the project record (cloned, skipped or failed, and when) shows where each project lives.
- **Clone safety.** Before cloning, check the repo's size through the runner's GitHub sign-in (the repo API's `size`), because git cannot report size before it downloads. Clone over HTTPS with the runner's own GitHub sign-in (`gh auth setup-git`), never a token in the URL. Use no submodules, `GIT_LFS_SKIP_SMUDGE=1`, only the `https` protocol allowed (`protocol.allow=never` with `protocol.https.allow=always`), and a timeout. Clone into a folder named after the normalized project name, so the folder name and project name always match. Nothing from the repo is run. Git does not copy hooks on clone, so hooks are not the risk here.
- **The real risk: instructions inside the repo.** Unattended jobs run with automatic approval in the project folder: Grok with `--permission-mode auto`, Muse with `--disable-approval --trust-workspace`, and Codex with `workspace-write` (`src/delegate.js`). A repo's own `AGENTS.md`, `CLAUDE.md` or other instruction files can steer those AIs. The allowed-owners list is the control for this: only repos from owners the user trusts are ever cloned. State this in the README next to the setting.
- **Allowed owners.** A new local setting in `~/.agent-hub/config.json`, for example `projectIntake.allowedOwners`, empty by default, so nothing is cloned until the user sets it on the runner. It stays local on purpose: someone holding the online hub passcode cannot change it. The work folder is also local, default `~/hub-projects`. When #174 syncs settings, this one must stay local.
- **GitHub link.** On approval, set the project's existing `github.repo` to the same repo, so issues and tasks sync the way `hub github link` does today. This is decision 4 below.
- **Hub rules in the repo.** After the first clone, the runner writes the output of `setupProject()` (`AGENTS.md` and `CLAUDE.md`) on a new branch, pushes it, and opens a pull request for the user to merge. Existing content is kept. It never pushes to the default branch and never merges. Deterministic code does this, not an AI. Only one runner opens it: claim the step in a transaction on the project record.
- **Remove.** `hub project remove` sets `removed`, turns `loop` off, and each runner unregisters the folder on its next pass. It does not delete folders.
- **Status.** `hub project list` shows each project's repo, approval, and per-runner state with any error. The same data is available from the online hub tool.

## Decisions for Casey

1. **Where approval happens.** A: from the online hub. B: only on a runner. Recommend A. Each runner's local allowed-owners list still decides what it will clone, and the passcode cannot change that list, so approval only catches mistakes, and A keeps it usable without a shell.
2. **Who opens the hub-rules pull request.** A: the runner, automatically, as above. B: a normal hub task an AI does. Recommend A. It is deterministic and needs no AI usage.
3. **Default allowed owners.** A: empty, so nothing is cloned until you add your owners on the runner. B: pre-filled with the repo owner of the hub itself. Recommend A.
4. **Link GitHub issues on approval.** A: yes, set `github.repo` so issues become tasks. B: no, link separately. Recommend A, because that is how you would add work from GitHub too.

## Out of scope

Running installs, builds or tests from a newly cloned repo. Merging or approving pull requests by any AI. Per-project access control in the online hub. Hosts other than GitHub. Multiple GitHub accounts on one runner. Deleting a project's folder. Changes to dispatch, retry or review rules.

Also out of scope here, but needed for the user's goal of directing everything from the online hub: a tool to turn the loop on or off for an existing project, and a control page on the online hub itself, so no AI app is required. These belong in their own issues, building on #76 and #143.

## Settle first

The online hub is a public address with one passcode, and this feature makes it more powerful. Settle or accept these open issues before enabling it: #11 (rate-limit `/register`, require OAuth parameters, pin the public URL), #43 (`CORS: *`, `DELETE /mcp` answering before auth), #69 (sign-out can leave new tokens valid) and #26 (unrelated files uploaded to Cloud Build, MCP batches uncapped).

## Tests

- Fake git and `gh`, with a fake clock, to cover: a request that is allowed, a request from a disallowed owner, owner names in different letter case, repo names with `..` or extra slashes, and two repos with the same name under different owners.
- Two runners both clone an approved project, and only one opens the hub-rules pull request. A new runner joining later clones every approved project from allowed owners on its first pass. A runner that dies mid-clone leaves a partial folder that the next pass detects and replaces. A repeated add for the same repo is idempotent.
- No runner clones before approval. A removed project is unregistered on every runner and its folder is kept.
- Clone safety: a test repo with a submodule, an LFS file, a non-https submodule URL and a size over the cap. Verify no submodule or LFS content is fetched, non-https is refused, and the size check and timeout stop it. Verify no token appears in the clone URL, the logs or the stored error.
- With `HUB_CLOUD=1`, no code path clones or starts a job. Verify with the Firestore emulator that the online hub only writes records.
- The hub-rules branch is pushed and a pull request is opened, and nothing is pushed to the default branch. Existing `AGENTS.md` and `CLAUDE.md` content is kept.
- Check that the online hub tools match the CLI output, reject unauthenticated calls, and never include local paths, command lines or credentials in what they return.
