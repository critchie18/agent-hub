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

- **Request record.** A new collection `projectRequests` holds one document per request: repo as `owner/name`, who asked (the app name from sign-in), when, state, the runner that claimed it, folder, approver, and a short redacted error. States: `requested`, `rejected`, `cloning`, `awaiting-approval`, `approved`, `failed`, `removed`, `expired`. Validate the repo with the existing `^[\w.-]+/[\w.-]+$` check and also reject `.` and `..` segments. The project name is the repo name, so two owners with the same repo name must be rejected with a clear message, because the folder basename is the project name.
- **Commands and tools.** Add `hub project add <owner/repo>`, `hub project list`, `hub project approve <id>` and `hub project remove <name>`, and matching online-hub tools `hub_project_add`, `hub_project_list`, `hub_project_approve` and `hub_project_remove`. In the online hub (`HUB_CLOUD=1`), `add` only writes the request. It never clones.
- **Runner step.** At the start of each daemon pass, before GitHub sync and dispatch, add a step that claims at most one `requested` record in a transaction, so two runners never take the same request. If the owner is not on the local allowed-owners list, mark it `rejected` with that reason. Otherwise clone with `git clone` over HTTPS into the work folder, using the runner's own GitHub sign-in (`gh auth setup-git`), never a token in the URL. Clone with hooks disabled (`core.hooksPath` pointed at an empty folder), no submodules, a timeout, a size check, and no execution of anything from the repo. Then record the folder in local `projectFolders`, set the state to `awaiting-approval`, and leave `loop` off.
- **Allowed owners.** A new local setting in `~/.agent-hub/config.json`, for example `projectIntake.allowedOwners`, empty by default, so nothing is cloned until the user sets it on the runner. It stays local on purpose: someone holding the online hub passcode cannot change it. The work folder is also local, default `~/hub-projects`.
- **Approval.** `hub project approve` moves the record to `approved`, records who and when, and turns on `loop` for the project. Until then no AI job starts for it. This reuses the existing person-approval idea (`approveTask`).
- **Hub rules in the repo.** After approval, the runner writes the output of `setupProject()` (`AGENTS.md` and `CLAUDE.md`) on a new branch, pushes it, and opens a pull request for the user to merge. It never pushes to the default branch and never merges. Deterministic code does this, not an AI.
- **Remove.** `hub project remove` turns `loop` off, unregisters the folder, and marks the request `removed`. It does not delete the folder.
- **Status.** `hub project list` shows each request with its state, runner and error. The same data is available from the online hub tool.

## Decisions for Casey

1. **Where approval happens.** A: from the online hub, but only for repos under the allowed owners on the runner. B: only on the runner. Recommend A. The allowed-owners list is the hard boundary, so the approval step only catches mistakes, and A keeps it usable without a shell.
2. **Who opens the hub-rules pull request.** A: the runner, automatically, as above. B: a normal hub task an AI does. Recommend A. It is deterministic and needs no AI usage.
3. **Default allowed owners.** A: empty, so nothing is cloned until you add your owners on the runner. B: pre-filled with the repo owner of the hub itself. Recommend A.

## Out of scope

Running installs, builds or tests from a newly cloned repo. Merging or approving pull requests by any AI. Per-project access control in the online hub. Hosts other than GitHub. Multiple GitHub accounts on one runner. Deleting a project's folder. Changes to dispatch, retry or review rules.

## Settle first

The online hub is a public address with one passcode, and this feature makes it more powerful. Settle or accept these open issues before enabling it: #11 (rate-limit `/register`, require OAuth parameters, pin the public URL), #43 (`CORS: *`, `DELETE /mcp` answering before auth), #69 (sign-out can leave new tokens valid) and #26 (unrelated files uploaded to Cloud Build, MCP batches uncapped).

## Tests

- Fake git and `gh`, with a fake clock, to cover: a request that is allowed, a request from a disallowed owner, owner names in different letter case, repo names with `..` or extra slashes, and two repos with the same name under different owners.
- Two runners claiming the same request: exactly one wins. A repeated request for the same repo is idempotent. An old request expires. A runner that dies mid-clone leaves a request another pass can recover.
- Clone safety: a test repo with a malicious hook, a submodule and a huge file. Verify no hook runs, no submodule is fetched, and the size cap and timeout stop the clone. Verify no token appears in the clone URL, the logs or the stored error.
- The loop stays off until approval, and approval turns it on. With `HUB_CLOUD=1`, no code path clones or starts a job. Verify with the Firestore emulator that the online hub only writes records.
- The hub-rules branch is pushed and a pull request is opened, and nothing is pushed to the default branch. Existing `AGENTS.md` and `CLAUDE.md` content is kept.
- Check that the online hub tools match the CLI output, reject unauthenticated calls, and never include local paths, command lines or credentials in what they return.
