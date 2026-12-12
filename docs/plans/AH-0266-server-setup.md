# AH-0266 · One-command server setup

## Goal

Setting up a computer that runs AI jobs (today: pvm-ai) is one repeatable command: the Linux installer. Run it again any time to repair or update. It covers everything a runner needs, including the separate AI account from AH-0241. No hand-made steps, no README checklist to follow, nothing an AI improvises on the machine.

Today that isn't so. The installer sets up one user and stops before the AI sign-ins. The README's server section (#179, PR #180) lists 11 manual steps learned the hard way. AH-0241's account, folders, wrapper and broker were set up by hand on pvm-ai (Dec 9). This plan folds all of that into `install.sh`.

## How it runs

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) --server
```

Run by the operator (srvadmin on pvm-ai) over SSH. `--server` is remembered in `~/.agent-hub/tools.json` like the other choices, so plain reruns keep doing the server steps. `--ai-user <name>` picks the AI account's name (default `hub-ai`, remembered). Without `--server` nothing changes for people installing on their own PC or Mac.

The installer runs in stages. Each step first checks whether it's already done, does only what's missing, and reports `OK`, `FAILED` or `skipped` in the summary, as today. One step failing doesn't stop the others, except where a later step depends on it (it is then `skipped: needs <step>`).

## Stages

### 1. Operator tools (today's installer, with the #179 fixes)

Everything the installer does now, as the operator: system tools, gh, gcloud, Node (nvm), uv, cf, hub, agent setup, Google sign-in, GitHub sign-in. Changes:

- **Google sign-in on a headless machine:** with no `DISPLAY`/`WAYLAND_DISPLAY`, use `--no-launch-browser` (link + code back) instead of `--no-browser`, which needs a second computer with gcloud (#179 item 2).
- **Codex internet access:** with `--server`, run `HUB_CODEX_NETWORK=1 hub setup-agents` (#179 item 5).
- **AI tools for the operator:** with `--server` they're installed only if the operator wants them interactively (`--with-<name>`); AI jobs no longer use the operator's copies.
- Fold in the open installer bugs that would bite a rerun: #39 (ask for sudo only when a step needs it; fixed-string matching), #311 (report the `gh` actually on PATH), #49 (keep an exported `HUB_HOME`).

### 2. The AI account (needs sudo)

- Create `hub-ai` with its own group, a home folder with mode 700, shell bash, no password login.
- Check it is in no admin group (`sudo`, `wheel`, `adm`, `docker`, `lxd`, `libvirt`). If it is, `FAILED` with the group named; the installer never removes groups on its own.
- Check the operator's home folder is closed to it (mode 700, or 750 without the AI account in its group). If not, `FAILED` with the `chmod` to run.

### 3. Folders and permissions (needs sudo)

| Path | Owner:group | Mode | What for |
| --- | --- | --- | --- |
| `/run/agent-hub` (via `/etc/tmpfiles.d/agent-hub.conf`, so it's back after a reboot) | operator:hub-ai | 2750 | broker socket |
| `/srv/agent-hub/share` | operator:hub-ai | 2750 | review copies (`jobs.shareDir`) |
| `/srv/agent-hub/projects` | operator:hub-ai | 2770, plus inherited (default) ACLs `u:<operator>:rwX` and `g:hub-ai:rwX` (`setfacl -R -m` and `-d -m`; `acl` package) | project working folders both can write: files either user creates stay readable and writable by the other |
| `/opt/agent-hub` | root:root | 755, no group/other write | hub code the AI account runs but can't change |
| `/usr/local/libexec/hub-job` | root:root | 755 | job wrapper (`scripts/hub-job`) |
| `/etc/sudoers.d/agent-hub` | root:root | 440, checked with `visudo -c` first | `operator ALL=(hub-ai) NOPASSWD: /usr/local/libexec/hub-job` |

- **Project folders:** new projects are cloned under `/srv/agent-hub/projects/<name>`. An existing project folder in the operator's home is not moved automatically; the summary lists it with the one command that moves it (`hub project move <name> /srv/agent-hub/projects/<name>`, a new small command that moves the folder and updates `projectFolders`). The installer never touches uncommitted work.
- **Access both ways is checked**, not assumed: the installer creates a file and a folder as hub-ai and checks the operator can change and remove them, and the other way round. The operator is not added to the hub-ai group; the named ACL is what gives it access.
- **Git safety for both users:** `safe.directory` for `/srv/agent-hub/projects/*` in each user's git config (folders owned by the operator, written by both). For the operator, any git command hub runs in those folders runs with repository-run programs off (`core.fsmonitor=`, `core.hooksPath=/dev/null`, no filters), so a job can't get code run as the operator through a repository's git config (AH-0241 step 5). This is a code change in hub (one helper every operator-side git call uses), plus a test.

### 4. Hub for both users, and the services (needs sudo)

- **Root-owned Node and hub for the AI account:** the official Node LTS tarball from nodejs.org, checked against its `SHASUMS256.txt`, unpacked to `/opt/node-<version>`, linked as `/usr/local/bin/node` and `npm`. `/opt/agent-hub` is the same commit as the operator's `~/agent-hub`, installed with `npm ci --omit=dev --ignore-scripts`, owned by root. `/usr/local/bin/hub` runs it. Updated on every rerun.
- **Broker settings first:** `hub config set jobs.brokerSocket /run/agent-hub/broker.sock` and `jobs.shareDir /srv/agent-hub/share` are set here, before the broker starts (`hub broker` refuses to start without the socket setting).
- **Broker:** system service `agent-hub-broker.service`, `User=` operator, running the operator's hub (`~/agent-hub`) with the operator's Node path written in at install time (rewritten each run, so a Node update doesn't break it).
- **Background loop:** system service `agent-hub.service` (`hub daemon run`) the same way, instead of the README's user unit + `loginctl enable-linger` (#179 item 7). The installer never turns the loop on; it only makes sure the service runs. `hub loop on` stays the person's step.
- Both are `enable --now` and checked with `systemctl is-active`. A broker that won't start is `FAILED` with its last log lines.

### 5. AI tools for the AI account

The installer runs itself again as the AI account: `sudo -u hub-ai -H bash install.sh --ai-account`, then once more for the sign-ins only (`--ai-account-signins`), with the person's terminal as its input and output rather than the log (#375: on Ubuntu 26.04's sudo-rs, a sudo inside a sudo with its output going to the log never got the keyboard). That second run uses the same tool list and code as everyone else, with:

- **On:** claude, codex, grok, antigravity, muse (always included with `--server`: Muse does issue triage and research, and must be signed in like the others), the Muse Code plugin for Claude Code (`muse-plugin`, off by default elsewhere, on with `--server`), uv, ripgrep/fd (already system-wide), the Claude Code and Antigravity plugins, agent setup (hub rules, skills, MCP entries) with `HUB_CODEX_NETWORK=1`.
- **Off:** gcloud sign-in and `hub init` (the AI account must never hold a database key; it reaches the hub only through the broker), its own Node/hub install (it uses `/usr/local/bin/node` and `hub`), docker, system packages (already done by the operator's run).
- Vendor installers put each AI in the AI account's own home (`~/.local/bin`, `~/.npm-global`), which is the PATH the wrapper gives jobs.

### 6. Sign-ins (interactive, one at a time)

Every sign-in a runner needs, by account. The installer asks for each one that is missing, checks it, and lists anything still missing in the summary.

| Sign-in | Operator (srvadmin) | AI account (hub-ai) | Why |
| --- | --- | --- | --- |
| Google, for the hub database (`gcloud auth application-default login`, quota project, `hub init`) | yes | **never** | Only the operator and the broker hold the database key. |
| Google Cloud CLI (`gcloud auth login --no-launch-browser`) | yes | **no** | Cloud Run and other GCP commands. Separate from the database sign-in above (pvm-ai today has only the database one). |
| Firebase CLI (`firebase login --no-localhost`; `firebase-tools` added to the tool list) | yes | **no** | Firestore rules, emulator tests, Firebase deploys. |
| Cloudflare (`cf auth login --no-browser`, checked with `cf whoami`) | yes | **no** | Cloudflare projects and deploys. |
| GitHub (`gh`) | yes (Casey's account, as today) | yes: fine-grained token (below) | The AIs push branches and open PRs as hub-ai. |
| Claude Code, Codex, Grok, Antigravity, Muse | optional (`--with-<name>`) | yes | AI jobs run as hub-ai. |

**Deploy sign-ins** (Casey, 2026-12-09): Google Cloud, Firebase and Cloudflare sign-ins live only on the operator account. hub-ai never gets them, so AI jobs can't deploy; an approved deploy (`hub task approve <id> deploy`) is run from the operator account (build step 6 automates that). The installer refuses to sign hub-ai in to these and doctor flags it if one is found.

The AI account's sign-ins:

Each sign-in (operator's and hub-ai's) is skipped when its check already passes, so a rerun asks only for what's missing. Every check is the same one hub uses before starting a job (`src/signin-guard.js`), so "signed in" means the same thing everywhere. Codes and links appear in the terminal only, never in the log.

| Account | Sign-in (as hub-ai) | Check |
| --- | --- | --- |
| Claude Code | `claude auth login` | `claude auth status --text` |
| OpenAI Codex | `codex login --device-auth` (the installer first says to turn on device code login in ChatGPT's security settings) | `codex login status` |
| Grok Build | `grok login --device-auth` | `grok models` |
| Google Antigravity | `agy` (link, then the code back) | hub's Antigravity check |
| Meta Muse Code | `muse`, then *Sign in with your browser* | hub's Muse check |
| GitHub | prompts for a fine-grained token (typed, not echoed) and stores it with `gh auth login --with-token`; then `gh auth setup-git` and a no-reply git identity | `gh auth status`, and the token can't push to `.github/workflows` |

The installer explains the GitHub token before asking: limited to the hub's repositories, Contents and Pull requests read/write, nothing else (AH-0241 step 7). It's typed into the terminal, never into a chat.

**Folder trust:** Claude Code, Codex and Muse ask once per folder whether to trust it (#179 item 4). Where a vendor documents a setting for trusted folders, the installer sets it for `/srv/agent-hub/projects`; where it doesn't, the summary lists the one-time step.

Sign-ins follow vendor terms: each AI is signed in by Casey, as the AI account, with Casey's own subscription. Nothing is copied from the operator's account, no API keys, and the installer never reads credential files (#170).

### 7. Switch jobs to the AI account

Set in the operator's config, through `hub config set` (no hand edits): `person.operatorUid=<operator's uid>` (the broker settings were set in stage 4). `jobs.runAs=hub-ai` is set only when stages 2 to 6 all passed, the installed hub has the git hardening from stage 3 (operator-side git in shared folders runs with repository-run programs off), and `hub doctor` reports the AI account ready (wrapper, broker, share folder, both-way folder access, and at least one AI signed in). Hub itself refuses to start jobs as `jobs.runAs` when that hardening is missing, so an older hub can't be switched over by hand either. Otherwise the summary says what's missing and jobs keep running as before. Rollback: `hub config set jobs.runAs ""`.

### 8. Final check

`hub doctor` runs as before, with a new **Server** section: the AI account, folders, wrapper, sudo rule, both services, each AI's sign-in as hub-ai, GitHub as hub-ai, and whether jobs run as hub-ai. Each `[fix]` line gives the installer option or the one command that fixes it.

## What happens to what's on pvm-ai now

The hand-made setup from Dec 9 used these same paths, so the first `--server` run adopts it: it replaces `/usr/local/bin/node` (copied from nvm) with the checked tarball, refreshes `/opt/agent-hub`, `hub-job`, the sudo rule and the broker service, and leaves the hub-ai account and folders as they are if they already match. The leftover uncommitted AH-0164 edits in `~/hub-projects/agent-hub` stay where they are until Casey decides; that folder is listed under "not moved".

## Tests

- **Installer CI** (`.github/workflows/installers.yml`): a new job in an Ubuntu container runs `install.sh --server` as a sudo user with `AGENT_HUB_SKIP_LOGIN=1`, then checks the account, groups, every path's owner and mode, `visudo -c`, the tmpfiles entry, that hub-ai can't read the operator's home or write the share folder, that the broker answers `hub status` for hub-ai and refuses `hub config`/`hub loop`, and that a second run changes nothing (idempotent). systemd isn't available in the container, so the services are checked on the unit files' contents and started with `systemd-run`-free stand-ins; pvm-ai is the real-systemd check.
- **Unit tests** for the new pieces in Node: the git helper that turns off repository-run programs, `hub project move`, doctor's Server section.
- **On pvm-ai** (with Casey): run `--server`, do the sign-ins, then AH-0241 step 8: one test job per AI with `hub run <id>`, including attempts from inside a job to approve a task and change config (both must fail). Then Casey turns the loop on.

## Out of scope

- Windows and macOS runner setup (`install.ps1` keeps its current behaviour); people's own computers are unchanged.
- Turning the loop on, merging and deploying: Casey's.
- Moving existing project folders without being asked.

## Order of work (each a PR, each reviewed by a different AI)

1. This plan.
2. Git hardening helper (every operator-side git call, e.g. `gitChanges()` in `src/cli.js`, goes through it) and `hub project move`. First, because switching jobs to hub-ai depends on it.
3. Stages 2–4 (account, folders with both-way access, wrapper, sudo, services) with the CI job.
4. Stages 5–7 (AI account's tools and sign-ins, switching jobs over) and doctor's Server section.
5. README: replace the server section's manual steps with `--server`.
6. Deploys without AI cloud sign-ins (its own hub task): in the runbook phase an AI writes the exact deploy commands and a different AI reviews them; after `hub task approve <id> deploy`, the hub service (operator account) runs those reviewed commands with the operator's sign-ins; an AI job (as hub-ai, no cloud sign-ins) then checks the result and records `hub deployed`. Until this exists, an approved deploy is run by hand from the operator account.
