# AH-0241 · Run AI jobs as a separate OS user

## Goal

Close the gap that keeps the automated loop off: AI jobs run as the operator's own account (srvadmin on pvm-ai), which also holds the hub's database key, the GitHub sign-in and the config. A job that leaves its process tree (double fork plus `setsid`) can pass the AH-0232 person check, and any job can edit the config or write approval fields straight to the database. Only OS-level separation closes this.

## Decision

Casey approved this plan on 2026-12-07 (7:31 AM CT) after Claude's review of Grocky's proposal, accepting that all AIs share one account and can read each other's sign-in files. Per-AI Linux accounts stay rejected (Casey, 2026-12-06). Casey lifted the pause to build it on 2026-12-09.

## Steps

1. **Settings, with defaults that keep today's behaviour** (this PR): `jobs.runAs` (`""` = the user running hub) and `person.operatorUid` (`null` = no uid check). A non-empty `jobs.runAs` stops every job before launch until step 4 lands, so a half-finished setup fails closed. `person.operatorUid` makes person-only commands require the operator's uid, ahead of the AH-0232 process check.
2. **Broker:** `hub broker`, run by the hub service as srvadmin, on a local Unix socket (`jobs.brokerSocket`) in a folder only the AI user's group can open (mode 750). Node can't read the caller's uid (`SO_PEERCRED`) without a native add-on, so the broker doesn't try to tell callers apart: it treats every caller as an AI job. It always sets `HUB_RUN_ID` on the command it runs, so person-only commands refuse, and it only runs the commands jobs need (`JOB_COMMANDS` in src/broker.js). The person runs hub directly as srvadmin, never through the broker. It is the only way jobs reach the database; the AI user holds no Firestore credential. Inside a job, `HUB_BROKER` (set by the wrapper in step 4) makes `hub`, including `hub mcp`, send its commands to the broker. An AI that unsets it only loses database access. Brokered commands run in the broker's own folder, never the job's, and never run git (a repository's config can make git run any program, such as `core.fsmonitor`, which would then run as srvadmin); the job's side works out its project and passes it as `HUB_DEFAULT_PROJECT`; an MCP call that names a folder gets that folder's name as its project.
3. **Config:** jobs read srvadmin's config through the broker and never write it: with `HUB_BROKERED`, every config write (`writeConfig`, `hub config set`) refuses, so a job can't, for example, turn on `hub agents unattended`. (Built with step 2.)
4. **Wrapper:** one root-owned `/usr/local/libexec/hub-job` with fixed `start`, `stop` and `usage` subcommands. The only sudo rule lets srvadmin run it as the AI user, with no password and a reset environment. The AI user has no sudo.
5. **Machine setup (Casey approves; done on pvm-ai with the loop off):** create the AI user (e.g. `hub-ai`), in no admin group (sudo, docker, lxd, adm). srvadmin's home is 700 or 750 without the AI user in its group. Working folders use a shared group with setgid folders so git doesn't refuse them. Check that no job-matching code needs `/proc/<pid>/environ` of another user. Before the AI user can write the working folders, every git command the hub service runs there as srvadmin (dispatch reading a folder's `origin`, any status or pull) must either run as the AI user through the wrapper or turn off repository-run programs (for example `-c core.fsmonitor= -c core.hooksPath=/dev/null` and no filters); otherwise a job can run code as srvadmin through the repository's git config.
6. **Sign-ins:** Casey signs each AI CLI in once under the AI user. No copied sign-in files (vendor terms).
7. **GitHub:** a fine-grained token for the AI user, limited to agent-hub contents and pull requests (write), with no workflows, admin or maintain rights, and no bypass on the main ruleset. Test that pushes under `.github/workflows` are refused.
8. **Proof, then loop on:** one test job per AI with `hub run <id>`, including attempts from inside the job to approve a task and to change config (both must fail). Then set `jobs.runAs` and `person.operatorUid`, and Casey turns the loop on. Rollback: set `jobs.runAs` back to `""`.

Each step is its own PR, reviewed by an AI from a different vendor than its author. Steps 5 to 8 change pvm-ai and wait for Casey's go-ahead.
