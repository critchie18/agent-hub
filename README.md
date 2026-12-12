# Agent Hub

A shared memory for all your AI tools (Claude, Google Antigravity, OpenAI Codex, Grok, Muse, or any other). When one runs out of usage, another picks up exactly where it stopped.

They share one database (Google Firestore) through a small command called `hub`. No AI is "in charge": each one checks the hub when it starts and updates it before it stops, so any of them can carry on alone.

## Why it exists

Agent Hub gets several AI tools to build software together, on their own, using only the flat-rate monthly plans you already pay for (about $20 to $30 each). Each plan is a small allowance that costs real money, so the hub spreads work across all of them by how much usage each has left: no plan runs dry while another sits idle, and no run is wasted.

You do three things: merge pull requests, approve deploys, and answer business questions. The AIs do the rest, and a different AI checks each one's work.

The hub is being built with the hub: the AIs write and review Agent Hub's own code through it. Once it runs reliably on its own, the same setup is used to write other software.

## Goal

Agent Hub aims to stay within the terms of every service it touches. It only automates how AIs call each other. Each computer you control runs the vendor's native CLI and signs in separately with your own subscription account.

Hub leaves authentication to the native CLI. It avoids API keys and pay-as-you-go API billing for subscription tools, vendor SDKs, proxies and relays, copied or shared sign-ins or auth files, and subscription sign-ins in CI or the cloud. The online hub only serves hub data. AIs run on your own computers. Agent Hub gives Antigravity
whole tasks to carry out as a subagent through `agy`. It must never relay raw
model calls from another agent loop through Antigravity, Claude Code, Codex,
Grok Build, or Muse Code. Hub checks credential-file metadata and asks each
vendor CLI for sign-in status. Credential contents stay with the vendor CLI.

This is the design intent. You're responsible for following the terms that apply to your accounts. Terms can change, so check them again before enabling anything new.

| Tool | Terms and policies | Headless and CLI docs |
|---|---|---|
| Claude Code | [Consumer terms](https://www.anthropic.com/legal/consumer-terms), [legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) | [Headless mode](https://code.claude.com/docs/en/headless) |
| Codex | [Terms of use](https://openai.com/policies/terms-of-use/) | [Non-interactive mode](https://developers.openai.com/codex/noninteractive), [CI/CD auth reference](https://learn.chatgpt.com/docs/auth/ci-cd-auth) |
| Antigravity | [Terms of service](https://antigravity.google/terms/) | [Headless mode](https://antigravity.google/docs/cli/headless/), [CLI overview](https://antigravity.google/docs/overview?tab=cli) |
| Grok Build | [Acceptable use policy](https://spacexsi.com/legal/acceptable-use-policy) | [Headless and scripting](https://docs.x.ai/build/cli/headless-scripting) |
| Muse Code | [Meta Model API terms](https://dev.meta.ai/legal/terms-of-service) | [Muse Code overview](https://developer.meta.com/ai/products/muse-code/), [Headless and CI](https://dev.meta.ai/docs/muse-code/extending#headless-and-ci) |

## What it keeps track of

| | What's stored | What it's for |
|---|---|---|
| **Tasks** | The job, its project, its priority, which AI has it | An AI claims a task, so two never work on the same one. That makes it safe to run several at once. |
| **Handoffs** | What was done, what's next | The next AI continues the work instead of starting over. Half-finished tasks are picked up first. |
| **Notes** | Research findings, sources, tags | One searchable library shared by every project and every AI |
| **Usage** | Which AI is out of usage, and until when | Shows you which tool to open next |

If an AI gets cut off mid-task without handing off, its task is released automatically after 6 hours and any other AI can take it over.

## Setup

`hub` connects with **your own Google account**, the same way you sign in to Google in a browser. There's no key file to download, store or leak. (This also works for Google Workspace and organization accounts, which block key files.)

### 1. Create the database (once, in your web browser)

1. Go to https://console.firebase.google.com and sign in with your Google account.
2. Click **Create a project** (or **Add project**), name it `agent-hub`, and click through. You can turn Google Analytics off.
3. In the left menu, open **Databases & Storage** (in some versions it's under **Build**) > **Firestore Database** > **Create database**.
   - Edition: **Standard**.
   - Location: the one closest to you (for example `nam5` for the US). This can't be changed later.
   - Rules: **Start in production mode**. This locks the data so only `hub` (signed in as you) can read it.
4. Find your **project ID**: click the gear icon next to **Project overview** > **Project settings**. It's on the **General** tab, and looks like `agent-hub-rsc`. You'll type it in step 4 below.

Firestore's free tier covers this easily: 50,000 reads and 20,000 saves a day. Without a payment method on the project, it can't charge you. If you ever went over the limit, it would just pause until the next day.

### Each computer: one command installs and updates everything

This installs (or updates, if you already have them) **all** the tools, then signs you in to Google and connects to the hub:

| | Windows | Linux |
|---|---|---|
| AI tools | Claude Desktop, Claude Code, OpenAI Codex, Grok Build, Google Antigravity CLI, Meta Muse Code | Claude Code, OpenAI Codex, Grok Build, Google Antigravity CLI, Meta Muse Code |
| Developer tools | Git, Node.js, jq, GitHub CLI, uv, Python, Google Cloud CLI, Cloudflare `cf`, ripgrep, fd, PowerShell 7, GitHub Desktop (curl is built in) | Git, curl, jq, Python + pip, build tools (gcc, make), ripgrep, fd, GitHub CLI, Node.js, uv, Google Cloud CLI, Cloudflare `cf` |
| Off by default (add with `--with-<name>`) | `docker`: Docker Desktop (needs WSL 2; Windows may ask to restart); `glab`: GitLab CLI; `psql`: PostgreSQL command-line tools (no server) | `docker`: Docker (official installer; adds you to the `docker` group); `glab`: GitLab CLI (latest official release); `psql`: PostgreSQL client |
| Claude Code review plugins | OpenAI's official [Codex plugin](https://github.com/openai/codex-plugin-cc), xAI's official [Grok Build plugin](https://github.com/xai-org/grok-build-plugin-cc), Trail of Bits' [second-opinion](https://github.com/trailofbits/skills/tree/main/plugins/second-opinion), and Google's [Conductor](https://github.com/gemini-cli-extensions/conductor) (also installed into Antigravity). Optional, off by default: the community-made [Muse Code plugin](https://github.com/rtravellin/muse-code-plugin-cc) (`muse-plugin`; not by Meta) | same |
| Agent Hub | the `hub` command, connected to your database | same |

**Grok Build updates.** The Windows and Linux Hub installers use the vendor's unified release feed for fresh installs and managed legacy 1.x migrations. Later runs use `grok update` on the installed unified channel. If the installer reports that Grok is signed out, open `grok` and sign in with your subscription. `AGENT_HUB_SKIP_LOGIN=1` skips the sign-in check, and `--no-grok` saves your choice to skip Grok on future runs. [Grok migration docs](https://docs.grok.com/build/whats-new)

**Windows:** open PowerShell (a normal window, not "as administrator") and paste:

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1 | iex"
```

Windows asks "Do you want to allow this app to make changes?" a few times; click **Yes**. It uses the project `agent-hub-rsc`; for a different one, first run `$env:AGENT_HUB_PROJECT = "your-project-id"` in the same window.

**Linux** (Ubuntu, Debian, Fedora and similar): open a terminal and run (with your project ID at the end):

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) agent-hub-rsc
```

It asks for your password to install system packages. (If `curl` is missing: `sudo apt install curl`, or `sudo dnf install curl` on Fedora.)

It also sets up every AI tool on the computer (you can rerun this part alone with `hub setup-agents`): each tool's **global** instructions get the hub rules, so in *any* folder the AIs search and save shared research notes and pick up handoffs when you say "continue"; and it offers Codex internet access for the commands it runs, so it can reach the hub. That part is opt-in: run `HUB_CODEX_NETWORK=1 hub setup-agents` to turn it on. Finally, it signs the computer in to **GitHub** once (a code and a link appear), so the AIs can push your work, and sets git's name and email if they're missing (using GitHub's private no-reply address).

**Log file:** every run saves a copy of everything it prints in `~/.agent-hub/logs/` (on Windows `C:\Users\<you>\.agent-hub\logs\`), keeping the last 10 runs. The end of the run shows the file's location, so you can upload the file when asking for help.

**Both:** your browser opens once to sign in to Google: use the account that owns the Firebase project. At the end you get a summary of what's installed. If anything failed, the messages say why; fix it and **run the same command again**: it only redoes what's needed. Run it again any time to **update everything**. Then open a new window and go to step 5.

**Choosing your tools.** Every tool the installers know is listed in [`tools.json`](tools.json) (the tool catalog), with whether it's on by default. Your own choices for each computer are saved in `~/.agent-hub/tools.json`. You don't need to edit either file:

```bash
hub tools                      # every tool: on or off, installed or not
hub tools off muse             # stop installing/updating Muse on this computer
hub tools on docker glab       # add tools that are off by default
hub tools add lazygit --winget JesseDuffield.lazygit --apt lazygit --command lazygit --description "Terminal UI for git"
hub tools remove lazygit       # remove a tool you added
```

Then run the installer to apply the changes. A tool you add can install with `--winget`, `--apt`/`--dnf`, `--npm`, `--uv` (Python tools) or `--script-windows`/`--script-linux` (an official `https://` install script); `--off` adds it switched off. Entries are checked for mistakes before anything installs.

**Leaving tools out (installer options).** Add `--no-<name>` for each tool you don't want, for example `--no-muse --no-grok`. Your choice is **remembered**, so later update runs leave those tools out too; `--with-<name>` brings one back, and `--list-skipped` shows what you've left out. Names: `claude`, `codex`, `grok`, `antigravity` (or `gemini`), `muse`, `claude-plugins`, `agy-plugins`, `ripgrep` (or `rg`), `fd`, `gh`, `gcloud`, `node`, `uv`, `cf` (or `cloudflare`), `docker`, `glab`, `psql`, `muse-plugin`, `hub`, `agent-setup`, `signin`, `github-signin`; Windows also `claude-desktop`, `git`, `jq`, `python`, `curl`, `pwsh`, `github-desktop`; Linux also `system`, `build-tools`. **Off by default:** `docker`, `glab` (or `gitlab`), `psql` (or `postgres`) and `muse-plugin` (a community-made Claude Code plugin for Muse Code; we read its code, but it isn't from Meta): add `--with-<name>` once and later runs keep it installed and updated; `--no-<name>` turns it off again. Steps that need a tool you left out are skipped too (for example, `--no-antigravity` also skips the Antigravity plugins).

- Linux: add the options at the end: `bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh) --no-muse`
- Windows: the one-line command can't take options, so paste this form instead:
  ```powershell
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1))) --no-muse
  ```

Each AI tool asks you to sign in to its own account the first time you start it (`claude`, `codex`, `grok`, `agy`, `muse`).

- **OpenAI Codex** supports GPT-6.2 Sol and GPT-6.2 Astra. To select one for a session, run `codex --model gpt-6.2-sol` or `codex --model gpt-6.2-astra`. See the [Codex model update runbook](docs/runbooks/AH-0002-codex-model-updates.md).
- **Grok Build** team seat tiers are Premium, Super and Ultra. The plan observed in this workspace is **Premium Team**. [Team seat tiers](https://docs.x.ai/x-subscription/pricing)
- **Google Antigravity** offers Gemini 4 Neon with a context window of up to 512K tokens. Run `agy models` for available model IDs. For example, `agy --model gemini-4-neon-high` selects the High variant. [Antigravity models](https://antigravity.google/docs/models)
- **Meta Muse Code** lets you switch models during a session with `/models`. [Muse Code configuration](https://dev.meta.ai/docs/muse-code/configuration)

**Reviews by other AIs, inside Claude Code:** run `/codex:setup` once, then `/codex:review` to have Codex review your changes (or `/codex:adversarial-review` for a tougher one). `/grok-build:review` has Grok review them (`/grok-build:critique` for a design and risk critique). For a second opinion from Codex or Antigravity, ask: `/second-opinion:second-opinion use Antigravity to review my uncommitted changes`. **Planning with Conductor** (Claude Code or Antigravity): run `/conductor:conductor-setup` once in a project, then `/conductor:conductor-new-track "what you want built"` to write a spec and plan, `/conductor:conductor-implement` to build it step by step, and `/conductor:conductor-review` to check the result against the plan. It keeps its plans in a `conductor/` folder in the project, so any AI can pick them up. **Muse Code reviews** (if you turned on `muse-plugin`): `/muse:check` once, then `/muse:review` or `/muse:critique`; `/muse:delegate` hands Muse a task.

The review plugins use your existing Codex, Grok and Antigravity sign-ins and count toward their usage limits. (Single-author review plugins for Muse, Antigravity and others exist, but are left out on purpose: plugins run with full access to your computer and update automatically, so only the AI companies' own plugins and well-known publishers are included.)

**Prefer to do it by hand?** Steps 2 to 4 below do the same for just what Agent Hub needs.

### A Linux server or cloud VM (no screen)

The Linux installer works on a VM you reach over SSH (Ubuntu 22.04/24.04, Debian 12 and Fedora are tested; it also worked on Ubuntu 26.04.1 in December 2026). Everything happens in the terminal; each sign-in gives you a link or a code to open on another device, such as your phone or PC. Type sign-in codes only into the terminal or the sign-in page, never into a chat with an AI.

1. **Use a normal user with sudo**, not root (the installer refuses to run as root). On a fresh VM, as root:
   ```bash
   adduser hubuser
   ```
   ```bash
   usermod -aG sudo hubuser
   ```
   (on Fedora: `usermod -aG wheel hubuser`), then log in as that user: `su - hubuser`.
2. **Run the installer** (it asks for your password for system packages):
   ```bash
   bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh)
   ```
   Leave out what you don't want on a server, e.g. `... install.sh) --no-muse --no-docker`. If your SSH connection drops, reconnect and run the same command again: it only redoes what's needed.
3. **Google sign-in** (asked during the install). With no screen, `gcloud` prints a command to run on a computer that has a browser and `gcloud` (for example your Windows PC); run it there, sign in with the account that owns the Firebase project, and paste back what it prints. If you don't have such a computer at hand, or the step tries to open a browser on the VM instead (for example it shows `Operation not supported` and waits), press Ctrl+C at that step and run:
   ```bash
   gcloud auth application-default login --no-launch-browser
   ```
   (open the link it prints on any device, then paste the code back), then run the installer again. It finishes the rest (`set-quota-project` and `hub init`) and skips what's already done.
4. **GitHub sign-in:** the installer does this (a code and a link appear). By hand: `gh auth login`, choose *Login with a web browser*, open the link on another device and enter the code; then `gh auth setup-git`.
5. **Open a new terminal** (log out and back in, or `source ~/.bashrc`) so the new commands are found.
6. **Clone your project into a work folder.** Don't work in `~/agent-hub`: that's the installer's own copy, and every installer run updates it and sets aside changes made there. The hub names a project after its folder, so keep the repository's name as the last folder:
   ```bash
   mkdir -p ~/hub-projects
   ```
   ```bash
   git clone https://github.com/you/project ~/hub-projects/project
   ```
   Then go into the folder and run any hub command there without `--project`, for example `hub task board`. That tells the hub where the project lives on this computer. Check it with `cat ~/.agent-hub/config.json`: `projectFolders` should list the folder. To drop an entry whose folder is gone for good (`hub project` marks it "folder missing"), run `hub project forget <name>`; folders in a temp folder are never recorded. If the project doesn't have the hub rules yet, `hub setup-project` writes them into its `AGENTS.md` and `CLAUDE.md`.
7. **Sign in to each AI and trust the folder.** Do this inside the project folder, one AI at a time:
   - **Claude Code:** `claude auth login`. Open the link it prints on another device and sign in; if the page shows a code, paste it at `Paste code here if prompted`. Check: `claude auth status --text`. Then start `claude` once in the folder, answer yes when it asks whether you trust the folder, and leave with `/exit`. ([Claude Code authentication](https://code.claude.com/docs/en/authentication), [trust](https://code.claude.com/docs/en/security))
   - **OpenAI Codex:** first turn on device code login in your ChatGPT security settings. Then `codex login --device-auth`, open the link on another device, sign in and enter the one-time code. Check: `codex login status`. Then start `codex` once in the folder, choose to trust it if asked, and leave with `/exit`. ([Codex sign-in](https://learn.chatgpt.com/docs/auth), [trust](https://learn.chatgpt.com/docs/agent-approvals-security))
   - **Grok Build:** `grok login --device-auth`. Check: `grok models`. The hub expects the first line to be `You are logged in with grok.com.`; if it says `cursor.com`, `hub doctor` can't confirm the sign-in yet ([#177](https://github.com/critchie18/agent-hub/issues/177)). ([Grok sign-in](https://docs.grok.com/build/overview))
   - **Google Antigravity:** `agy`. Over SSH it prints a sign-in link; open it on another device, sign in, and paste the code it shows back into the terminal. ([Antigravity sign-in](https://antigravity.google/docs/install))
   - **Meta Muse Code:** `muse`, then choose *Sign in with your browser* (`/login` reopens the choices later). Answer yes when it asks whether you trust the folder. ([Muse sign-in](https://dev.meta.ai/docs/muse-code/auth), [trust](https://dev.meta.ai/docs/muse-code/permissions))
   - **Cloudflare (optional):** `cf auth login --no-browser`.
8. **Give Codex internet access** for the commands it runs, so it can reach the hub. This is opt-in:
   ```bash
   HUB_CODEX_NETWORK=1 hub setup-agents
   ```
   It should report `added` (or `unchanged`) for "OpenAI Codex: internet access for commands (hub)".
9. **Check it:** `hub doctor`.
10. **Run the hub in the background as a service**, so it starts at boot and keeps running after you log out. First check whether the loop is on (`hub loop` only shows it): with the loop on, the service starts AI jobs on its first pass.
    - A service doesn't get your shell's PATH, so collect what it needs: `command -v hub` and `echo "$PATH"`.
    - Create `~/.config/systemd/user/agent-hub.service`, with your own values from those two commands in place of the examples (an nvm install puts Node's version in both paths, so update the file if you change Node versions):
      ```ini
      [Service]
      Environment=PATH=/home/hubuser/.nvm/versions/node/v26.14.0/bin:/home/hubuser/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin
      ExecStart=/home/hubuser/.nvm/versions/node/v26.14.0/bin/hub daemon run
      Restart=on-failure
      [Install]
      WantedBy=default.target
      ```
    - Keep your user's services running at boot and after logout ([loginctl](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)):
      ```bash
      sudo loginctl enable-linger hubuser
      ```
      Check: `loginctl show-user hubuser --property=Linger` prints `Linger=yes`.
    - Start it:
      ```bash
      systemctl --user daemon-reload
      ```
      ```bash
      systemctl --user enable --now agent-hub.service
      ```
      Check: `systemctl --user is-active agent-hub.service` prints `active`, and after a minute `hub daemon status` shows a heartbeat.
11. **Turn on the loop for each project.** Without it, the hub never starts AI jobs on its own. Inside the project folder:
    ```bash
    hub loop on
    ```
    It starts the first jobs right away (up to `maxJobs`, default 2, on this VM) and prints what it started and why other tasks are waiting. After that, the service keeps it going every 60 seconds. The setting is saved on the project in the shared database, so it applies on every computer that has the project's folder. `hub loop off` turns it off (running jobs finish).

To stop just this VM from starting jobs at any time, run `hub pause` (and `hub resume` to turn it back on).

### 2. Install the tools (by hand)

Works on **Windows, Linux and Mac**. You need three programs. To check whether you already have each one, open a terminal (on Windows: PowerShell) and type the command shown:

| Program | Check | Get it |
|---|---|---|
| **Node.js** 20 or newer | `node --version` | https://nodejs.org (the LTS version) |
| **Git** | `git --version` | Windows: https://git-scm.com/download/win. Linux: e.g. `sudo apt install git` |
| **Google Cloud CLI** | `gcloud --version` | https://cloud.google.com/sdk/docs/install. Windows has a normal installer; Linux and Mac have step-by-step instructions on that page. |

After installing, close the terminal and open a new one so it finds the new programs.

### 3. Sign in to Google (by hand)

Run these one at a time. Use your own project ID in the second one:

```bash
gcloud auth application-default login
```

This opens your browser. Sign in with the **same Google account** that owns the Firebase project, and click **Allow**. (On a Linux computer without a browser, add `--no-browser` and follow the instructions it prints.)

```bash
gcloud auth application-default set-quota-project agent-hub-rsc
```

This tells Google which project the database usage belongs to. It's still free.

If `hub` ever says Google didn't accept the sign-in (work and school accounts sometimes expire sign-ins), just run the first command again.

### 4. Install the `hub` command and connect (by hand)

The easiest route is to have one of your AIs do it. Open Claude Code, Antigravity CLI, Codex, Grok Build or Muse Code in any folder and paste (with your project ID):

> Install Agent Hub for me: clone the GitHub repository critchie18/agent-hub into my home folder, run `npm install` and then `npm install -g .` inside it, then run `hub init agent-hub-rsc` and tell me whether it connected. If anything fails, fix it and explain what you did in plain words.

To do it yourself, run these one at a time. They work the same in PowerShell (Windows) and in a Linux or Mac terminal:

```bash
cd ~
```
```bash
git clone https://github.com/critchie18/agent-hub.git
```
```bash
cd agent-hub
```
```bash
npm install
```
```bash
npm install -g .
```
```bash
hub init agent-hub-rsc
```

You should see `Connected to the database in Firebase project "agent-hub-rsc"`.

Keep the `agent-hub` folder in your home folder. The `hub` command runs from it, and updating later is just `git pull` inside it.

**If something goes wrong:**
- **Windows: "running scripts is disabled on this system"** when you type `hub` or `gcloud`. Run this once in PowerShell, then try again:
  ```powershell
  Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
  ```
- **"hub is not recognized" / "command not found".** Close the terminal and open a new one, so it picks up the newly installed command.
- **Linux: "EACCES: permission denied"** during `npm install -g .`. Your Node.js came from the system package manager. Run these once, open a new terminal, and run `npm install -g .` again:
  ```bash
  npm config set prefix ~/.local
  ```
  ```bash
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc
  ```
- **"The database refused access".** Make sure you signed in (step 3) with the Google account that owns the Firebase project.

**Using a key file instead.** If your Google account allows downloading keys (Project settings > Service accounts > Generate new private key), you can skip the Google Cloud CLI and step 3, and run `hub init --key <downloaded-file.json>` instead.

### 5. Turn it on for a project

In each project folder, run:

```bash
hub setup-project
```

This adds the hub rules to `CLAUDE.md` (read by Claude Code) and `AGENTS.md` (read by Google Antigravity CLI, OpenAI Codex and many other tools). If those files already exist, your own content is kept and the hub section is added at the end.

**Grok Build and Muse Code:** I couldn't confirm which instruction file each one reads. If one of them doesn't seem to follow the rules, start its session with:

> Run `hub protocol --agent grok` and follow it.

(Use `--agent muse` for Muse.)

**Codex** (only if you didn't use the one-command installer, which does this for you): by default, Codex blocks internet access for the commands it runs, and `hub` needs the internet to reach the database. Add these lines to Codex's settings file (create it if it doesn't exist), or ask Codex to do it for you. The file is `~/.codex/config.toml` on Linux and Mac, and `C:\Users\<you>\.codex\config.toml` on Windows.

```toml
[sandbox_workspace_write]
network_access = true
```

### Hub tools inside every AI (MCP server and skill)

`hub setup-agents` (run by the installer) gives every AI tool on the computer (Claude Code, Codex, Antigravity, Grok Build and Muse Code) the hub as **tools** it can call directly, through hub's built-in MCP server: `hub_start`, `hub_task_new`, `hub_task_phase`, `hub_task_review`, `hub_note`, `hub_search`, `hub_memory`, `hub_handoff`, `hub_done`, `hub_usage` and more. Each tool is registered under its own agent name, so the hub always knows which AI did what, and nothing has to be typed into a shell (no quoting trouble in PowerShell, and it works inside Codex's sandbox). It also installs an **`agent-hub` skill** that explains the routine (start, phases and reviews, handing off before a usage limit), which each AI loads when it's relevant.

- **Desktop apps:** the Codex app reads the same settings as the `codex` command, and the Antigravity app shares `agy`'s, so they get the tools and skill too. **Claude Desktop** keeps its own settings: hub adds its tools there as well (restart Claude Desktop after setup). Claude Desktop only takes skills by upload, so hub writes `~/.agent-hub/agent-hub-skill.zip`: in Claude Desktop, go to **Customize > Skills > Upload a skill** and choose it (once, and again after an update changes it). Claude Desktop chats aren't in a project folder, so there the AI names the project on each hub call.
- See what's registered: `claude mcp list`, `codex mcp list`, `agy mcp list`, `grok mcp list`, `muse mcp list`. `hub doctor` checks it too.
- To run the server yourself (for any other MCP-capable tool): `hub mcp --agent <name>`.

### The hub online (for the ChatGPT app, Grok Bot and other apps)

Apps that can't run anything on your computer, such as the ChatGPT app and Grok Bot, can use the hub online: the same tools, served from **Google Cloud Run in your own Firebase project**, reaching the database with the service's own identity (no key files). Each app signs in once with your **hub passcode** and says which AI it is, so the hub always knows who did what.

1. Turn on billing for the Firebase project (Google requires it to run a service; the hub stays within the monthly free amounts). Set a $1 budget alert while you're there: [Google Cloud console > Billing](https://console.cloud.google.com/billing).
2. On your computer: `hub online setup`. It turns on the Google services needed, creates the online hub's identities, builds and starts it (one small instance at most, nothing running while idle), and shows **your passcode (once: keep it in your password manager)** and how to connect each app.
3. Connect the apps:
   - **ChatGPT:** Settings > Apps & Connectors > Advanced settings > Developer mode on, then add a custom connector with the URL `hub online setup` printed (it ends in `/mcp`) and OAuth sign-in. Choose `chatgpt` on the hub's sign-in page. (On ChatGPT Plus, custom connectors may be read-only.)
   - **Grok Bot:** ask it in chat to add a remote MCP server named `agent-hub` with that URL; choose `grok-bot` when it signs in, or give it a fixed token from `hub online token --agent grok-bot`.
   - **Antigravity** (the app or `agy`, on any computer, including one without hub installed): see below.

#### Antigravity and the online hub

Antigravity takes a remote MCP server with a fixed token. Name it `agent-hub-online`, so it doesn't clash with the `agent-hub` tools that `hub setup-agents` adds on a computer where hub is installed.

1. **Make a token** on the computer where hub is installed (it's shown only once; copy it):
   ```bash
   hub online token --agent antigravity
   ```
   It starts with `hubs_`. Keep it like a password; `hub online signout` cancels it (and signs every app out).
2. **Add the server** on the computer where you use Antigravity, either way:
   - With the `agy` command (replace `YOUR-TOKEN`; your address is in `hub online status`):
     ```bash
     agy mcp add --header "Authorization: Bearer YOUR-TOKEN" agent-hub-online https://YOUR-HUB.run.app/mcp
     ```
   - Or by hand: open `%USERPROFILE%\.gemini\config\mcp_config.json` on Windows (`~/.gemini/config/mcp_config.json` on Mac and Linux), create it if it isn't there, and add the server inside `mcpServers` (keep any servers already listed):
     ```json
     {
       "mcpServers": {
         "agent-hub-online": {
           "serverUrl": "https://YOUR-HUB.run.app/mcp",
           "headers": { "Authorization": "Bearer YOUR-TOKEN" }
         }
       }
     }
     ```
3. **Restart Antigravity** and check: `agy mcp list` (or the MCP panel in the app, `/mcp` in `agy`) shows `agent-hub-online`. Ask it: *"Use agent-hub-online to search for AI agent."*

The app and `agy` share this settings file, so it's set up for both at once.

Later: `hub update all` updates hub on your computer and then the online hub (or `hub online update` for just the online one), `hub online status`, `hub online passcode` (new passcode; signs every app out), `hub online signout`, `hub online off` (removes the service; your data stays). Changes made online reach GitHub issues the next time a computer runs `hub start` or `hub github sync`.

### Sending a job to another AI

Tell any AI "**ask muse to create a web page**" (or codex, antigravity, grok, claude, grok-bot, chatgpt). It becomes a hub task for that AI (`hub ask muse "create a web page"` does the same):

- **If that AI can run on this computer and has capacity**, it starts on the job right away, in the background, in the project's folder, and marks it done in the hub when finished. Follow it with `hub task show <id>`; its output is saved under `~/.agent-hub/runs/`. Each runs in its own no-questions mode, limited to the folder: Claude Code may edit files and run only `hub` and `git`; Codex stays in its workspace sandbox; Muse keeps its sandbox on; Antigravity and Grok Build use their automatic-approval mode.
- **If local capacity is full**, the request stays queued and dispatch can start it when a slot opens, even with the project loop off. Use `--no-run` to create a task without authorizing a background start. Grok Bot and ChatGPT assignments are picked up when that AI next opens the project.

### The automated loop

The hub can automatically start the next AI job after each change (a review, rework after review notes, or the next phase's work), up to `maxJobs` (default `2`) at a time on a computer. It is **off by default** so background jobs never run in a project without your say-so:

```bash
hub loop on          # turn the automated loop on for this project
hub loop off         # turn it off for this project (running jobs finish)
hub run              # start the next jobs now, and see why other tasks are waiting
hub pause            # stop starting jobs on this computer (running jobs finish)
hub resume           # restart the loop on this computer
```

`hub loop on|off` is saved on the project; `hub pause` and `hub resume` are the per-computer stop switch. Deploys always wait for your OK (`hub task approve <id> deploy`).

**One task with the loop off.** `hub run <id>` starts just that task now, even when the loop is off for its project, and starts nothing else. Every other check still applies: the per-AI cap, `maxJobs`, one writer per folder, usage limits, a reviewer from a different company, approvals, the review breakers, `hub pause`, and the runner and sign-in checks. If it can't start, it says why. To get one pull request reviewed with the loop off:

```
hub task link AH-0042 pr https://github.com/you/repo/pull/7
hub run AH-0042
```

The loop switch is yours, so by default only a person can use `hub run <id>`. It is refused inside an AI's job (`HUB_AGENT` or `--agent` set) and through MCP. To let AIs use it too, set `{ "run": { "agentsMayStartOne": true } }` in `~/.agent-hub/config.json` (default `false`).

**Commands only a person can use.** These are:
- `hub run <id>`;
- `hub task approve`;
- `hub review-reset`;
- raising `agents.<ai>.maxParallel` with `hub config set`.

They are refused when `--agent` or `HUB_AGENT` is set, or through MCP. An AI could unset `HUB_AGENT`, so hub also checks its processes (AH-0232) and refuses when:
- `HUB_RUN_ID` is set (every hub job has it);
- an AI's job process or hub's job supervisor started this command (through any number of shells), or leads its session or process group;
- on Linux, hub runs inside a sandbox: a user namespace or a nested PID namespace, such as Codex's command sandbox. Other processes are hidden there, so hub can't tell;
- hub can't read the process list (it fails closed).

Commands you run in your own terminal, or through a remote shell such as `runuser` or `ssh`, aren't affected. Setting: `{ "person": { "checkProcesses": true } }` (default `true`). Set it to `false` only on a computer where hub runs in a container on purpose (rootless containers and Flatpak terminals use a user namespace); `hub doctor` shows it as something to fix.

Limits:
- A job that deliberately leaves both its process tree and its session isn't caught. Only giving each AI its own account would close that (AH-0241).
- On macOS, it isn't verified yet whether Codex's sandbox hides the processes above it.

**Per-AI parallel limits.** Agent Hub defaults to one run per AI on each computer. The cap applies across projects and alongside `maxJobs` and the one-writer-per-folder limit. A reservation holds capacity before spawn and until the runner and its remaining job processes exit, including after the task moves on.

```bash
hub agents
hub config get agents.codex.maxParallel
hub config set agents.codex.maxParallel 2
hub config unset agents.codex.maxParallel
```

Set a cap of 2 from a person's interactive terminal. Lowering it leaves admitted jobs running and blocks new starts until usage drops below the cap. `hub status` shows occupied slots, and `hub doctor` explains malformed settings or unreadable job records.

Agent Hub also counts live legacy leases and jobs from the pre-upgrade register. `jobs.countProcesses` controls legacy register counting. `jobs.countUnregistered` controls discovery of other headless CLI processes by this user. Both default to `true`. New reservations always count. See [settings](docs/settings.md) for the configuration details.

The count is per computer. Until jobs are counted across computers (AH-0177), **run the loop on one computer only**: `hub status` warns when another computer is running the same AI.

Set `maxRetries` in `~/.agent-hub/config.json` to a nonnegative integer. The default of
`1` parks a task after two jobs end without moving it forward. A job that ends because its AI hit its usage limit doesn't count (see *Background jobs that hit a limit*). A phase parks after
`maxRetries + 2` fail verdicts, allowing for another round of rework. The hub records
the reason in the task history and sends it to the linked issue on the next GitHub sync.

Set `reviewFailureBreaker` to the number of distinct tasks whose review jobs can
fail consecutively before the hub stops assigning reviews to that AI (default `3`,
valid range `1`–`1000`). A recorded verdict resets the streak until the breaker
opens. Work jobs remain eligible. After investigating, run `hub review-reset <ai>`
from an interactive terminal to resume automated reviews.

Set `reviewTools` to choose which Agent Hub tools a review job may call. The default is
`["hub_claim", "hub_task_show", "hub_search", "hub_task_review"]`. Review jobs run with
no one to approve anything, so each AI is started with exactly this list and nothing else:
Claude's `--allowedTools`, Codex's `enabled_tools`, Antigravity's `--settings` allow rules
and Grok's `--allow` rules. The review instructions name the same list. Rules:

- You can add only read-only tools: `hub_status`, `hub_task_board`, `hub_tasks`,
  `hub_task_show`, `hub_search`, `hub_memory`, `hub_kb`, `hub_show`, `hub_last`,
  `hub_agents`, `hub_usage`. Any other tool stops the review job from starting, with an
  error that names it.
- `hub_claim` and `hub_task_review` are always included, because a review can't claim the
  task or record its verdict without them.
- `hub_search` is in the default because the hub routine tells every AI to search before
  deciding. Without it, a review stops at its first step.

```json
{ "reviewTools": ["hub_task_show", "hub_search", "hub_kb"] }
```

Set `agents.antigravity.reviewReadPaths` to choose which extra folders an Antigravity
review job may read. A review can always read the project folder and its own
instructions file. Antigravity runs headless, so it refuses any other read that has no
allow rule, and the job ends with no output. The default is the Agent Hub skill folder
that `hub setup-agents` installs for Antigravity (`~/.gemini/skills/agent-hub`), because
Antigravity reads that skill at its first step. Rules:

- The setting replaces the default list. Keep the skill folder in it unless you have a
  reason not to.
- Each path must be absolute (a leading `~` means your home folder), with no wildcards or
  brackets. It can't be the whole disk or your whole home folder.
- An invalid value stops the Antigravity review job from starting, with an error that
  names the value.
- Write access is still denied, as are commands, unsandboxed runs and URLs. This setting
  only adds read access.

```json
{ "agents": { "antigravity": { "reviewReadPaths": ["~/.gemini/skills/agent-hub"] } } }
```

Set `agents.antigravity.buildPermissions` to add Antigravity permission rules for work and
rework jobs. Hub passes a build profile with `--settings` on every one of these jobs. The
allow and deny lists in `~/.gemini/antigravity-cli/settings.json` are ignored for these
jobs: Antigravity replaces each list with the one hub passes (checked with Antigravity
1.5.25). The profile has three parts:

- Rules hub adds for each job: write access to the project folder and the whole temp
  folder (`/tmp` on Linux; jobs make worktrees there), read access to hub's job files (`~/.agent-hub/runs`) and the Agent Hub
  skill folder, the Agent Hub tools (`mcp(agent-hub/*)`), and no access to `~/.ssh`,
  `~/.config` or hub's key file.
- The profile that ships with hub (`DEFAULT_AGY_BUILD` in `src/delegate.js`). It allows
  the git, GitHub and test commands a build job needs, and denies the risky ones, such as
  pushing to main, force pushes, `git add .`, `rm`, `node -e`, `curl`, and hub commands that
  change hub's switches or settings (`hub loop`, `hub agents`, `hub task approve`). It was tested
  with Antigravity 1.5.25.
- Your `allow` and `deny` rules from this setting, added after the shipped rules.

Rules for the setting:

- It is an object with only `allow` and `deny` lists. Each entry is an Antigravity rule
  such as `command(npm run lint)` or `read_file(/path)`. A path that starts with `~` means
  your home folder. See
  [Antigravity permissions](https://antigravity.google/docs/permissions).
- It only adds rules. It can't remove a deny rule that ships with hub, and in Antigravity
  deny beats allow.
- An allow rule can't match everything, so `command(*)`, `command(regex:.*)`,
  `write_file(*)`, `write_file(/)` and `read_file(~)` are refused.
- These are string matches on the command text, not a sandbox. Antigravity's `read_file`
  and `write_file` rules don't cover shell commands: in a live run, `cat` read a file
  that a `read_file` deny rule covered. So the shipped profile also refuses any command
  that has `~` at the start of a word or after any character other than a letter or
  digit, or names `../`, a home folder, a settings folder (`.ssh`, `.config`, `.gemini`
  and others), or an absolute path outside the temp folder (so wildcards such as
  `/h*/` can't reach them). Shipped allow rules accept no shell control characters
  (`; & | < > $ ( ) { }`, backticks, tabs or line breaks), so an allowed command can't chain to
  one that isn't allowed. Antigravity build jobs are told to write commit messages and
  PR bodies to a file (`git commit -F`, `gh pr create --body-file`). Don't add
  `--sandbox` or `--mode auto` to these jobs: in the live run, `--sandbox` let every
  command run.
- End a command deny pattern with `.*`, not `( .*)?`.
- Don't use backslash escapes in a rule: Antigravity reads `\.` as `.`, which matches any
  character. Use a character class instead, such as `[.]`, `[*]` or `[$]`. In tests, Antigravity did not match
  deny patterns that ended in `( .*)?`.
- An invalid value stops the Antigravity work job from starting, with an error that names
  the value.

```json
{ "agents": { "antigravity": { "buildPermissions": { "deny": ["command(npm publish)"] } } } }
```


Set `reviewPacket` to control how review jobs read a pull request. When a task under review
links a GitHub pull request (`hub task link <id> pr <url>`), hub copies the pull request into
a read-only folder before the review starts:
- `pr.md`, with the head commit.
- `diff.patch`.
- `files.txt`, the changed-file list.
- `checks.txt`, the CI results.
- `comments.md`.
- `links.txt`, links that weren't copied.
- The changed files at that commit, under `files/`.

Hub does this itself with read-only GitHub requests through this computer's `gh` sign-in.
The reviewing AI only reads files, so it needs no shell, git, gh or network. Rules:

- The core files are always written. Changed files are copied while the copy stays under
  `maxPacketBytes`; the rest are listed in `files.txt` as not copied.
- Only pull requests in `allowedRepos` are copied. The default is the project's own
  repository: its hub link, or its folder's `origin` remote.
- Everything copied is marked as untrusted data, not instructions.
- The copy is pinned to one commit. If the pull request moves while it's copied, the review
  doesn't start. The reviewer's verdict note must name that commit (at least 12 characters),
  or hub refuses the verdict.
- If the copy can't be made (GitHub error, not signed in, repository not allowed), the review
  doesn't start and it isn't counted against the reviewer. Hub tries again after
  `retryMinutes`.
- With `enabled` false, reviews of pull requests run without a copy and can't pass.
- For a pull request from a fork, the changed files are read from the main repository and
  may not be found there; they are then listed as not copied, and the diff still covers
  them.
- Copies hold the pull request's code. They are kept in `~/.agent-hub/runs` with the run
  logs, so treat that folder as private.
- An invalid value stops review jobs from starting, with an error that names the setting.

Defaults:

```json
{ "reviewPacket": { "enabled": true, "allowedRepos": null, "maxDiffBytes": 1000000,
  "maxFileBytes": 200000, "maxFiles": 300, "maxPacketBytes": 5000000, "maxComments": 200,
  "maxChecksBytes": 200000, "retryMinutes": 30 } }
```

### Native runner settings

In `~/.agent-hub/config.json`, `agents.<agent>.installRoots` defaults to `[]`.
For a custom installation, add the absolute path of its dedicated local directory
to the array. This supplements the defaults for that runner. Put that
installation's official command on PATH before any user wrapper. Hub validates
the first PATH match and understands native standalone binaries, the documented
Codex npm layout, Grok's managed binaries, and the reviewed Muse launchers.
On POSIX, `~/.local/bin/grok` can link directly to the managed
`$GROK_HOME/bin/grok` (by default `~/.grok/bin/grok`).
Windows setup checks npm’s global prefix for Codex. If you use a custom prefix,
keep `NPM_CONFIG_PREFIX` set or add the prefix to `agents.codex.installRoots`.
Keep install roots out of cloud-synced folders and use a dedicated directory
instead of a home directory or a shared bin. If Doctor reports a modified or
unsupported launcher, reinstall with the vendor installer or update Hub for
support for the newer launcher. See the [native runner spec](docs/specs/AH-0166-native-runner-credentials.md)
for the platform-specific layouts.

### Settings (phases, cloud-build route, cross-vendor review, pilot metrics)

All of these settings live in `~/.agent-hub/config.json` (manageable with `hub config list|get|set|unset`) and default to keeping existing behavior unchanged. See [settings](docs/settings.md) for the full schema.

- **`phases.bySize`** (default `{}`): phase lists per task size, such as `{ "small": ["dev", "review"], "large": ["planning", "dev", "review"] }`. A task picks its size from the `size` field (`hub task new "..." --size small`) or a `size:<name>` label (including on imported GitHub issues). When a task's size matches an entry, new tasks start in the first configured phase and a passed review advances to the next configured phase (or `done` after the final phase). With no size set (or no matching entry), hub uses the standard phases.
- **`route.cloudBuild`** (default `false`), **`route.cloudBuildVendors`** (default `["claude-cloud", "codex-cloud", "grok-cloud", "antigravity-remote"]`), and **`route.cloudBuildLabels`** (default `["cloud-build"]`): marks tasks built by a vendor cloud agent via a task field (`--cloud-build` / `route: "cloudBuild"`) or a matching label (`cloud-build`, `route:cloud-build`, or `cloud-build:<vendor>`). When enabled, hub only tracks those tasks (linking the PR and recording metrics) and never dispatches a local job for them. `route.cloudBuild` also accepts an object form `{ "enabled": true, "allowedVendors": [...], "labels": [...] }`.
- **`review.crossVendor`** (default `true`, required): requires reviews to come from a different vendor than the task builder. Hub records the builder and `builderVendor` on the task (when created with `--builder`, claimed/moved in `dev`, or when linking a PR) so local dispatch and `hub task review` can check that the reviewer's vendor differs. Turning `review.crossVendor` off through `hub config set` requires a person in an interactive terminal, and only covers the work of steps other than code: code is always reviewed by a different company.
- **`review.acceptGithubReview`** (default `false`; only a person in a terminal can turn it on): when enabled, a cross-vendor review posted on the task's linked GitHub PR satisfies the hub review gate for `dev`, allowing a cloud-built task to reach `done`. It counts only when the reviewer's vendor differs from the task's recorded builder vendor and the PR is merged or approved (and not requesting changes or dismissed). Optional `review.githubReviewerVendors` maps custom GitHub logins to vendor or agent names.
- **`pilot.metrics`** (default `false`): when enabled, records per-task pilot metrics on the task: start-to-merge time, review rounds and rejection reasons, builder and vendor, reviewer and vendor, phases used, PR link, CI failures (from GitHub check runs/statuses), and follow-up tasks filed (`--follow-up-of <id>`). It never scrapes credentials or usage screens.

Example:

```json
{
  "phases": {
    "bySize": {
      "small": ["dev", "review"],
      "large": ["planning", "dev", "review"]
    }
  },
  "route": {
    "cloudBuild": true,
    "cloudBuildVendors": ["claude-cloud", "codex-cloud", "grok-cloud", "antigravity-remote"],
    "cloudBuildLabels": ["cloud-build"]
  },
  "review": {
    "crossVendor": true,
    "acceptGithubReview": true
  },
  "pilot": {
    "metrics": true
  }
}
```

### Background maintenance

`hub tick` makes one pass. It syncs GitHub for linked projects known on this computer and for the current project, reaps dead or expired run leases, dispatches available work, and records a local heartbeat. `hub tick --no-github` skips GitHub sync. The heartbeat appears in `hub status` and `hub doctor`, with a warning after three tick intervals.

```bash
hub daemon start                 # start ticking locally every 60 seconds
hub daemon start --interval 120  # choose the interval when starting
hub daemon status                # see the process, heartbeat and log
hub daemon stop                  # finish the current pass and exit
hub daemon setup                 # print systemd, launchd and Task Scheduler instructions
```

The daemon is off by default. It runs with the local user's sign-ins and starts work only for projects that have enabled `hub loop`. It shares the computer's `maxJobs` limit with interactive commands. `hub pause` stops new jobs while sync, reaping and heartbeat updates continue. For login startup, follow the printed instructions for your platform.

**When the hub can't work, it says so.** Each pass records what this computer can't reach: an AI that isn't signed in (or whose command won't start), GitHub (gh signed out, or GitHub unreachable), a project folder that is gone, or every AI at once (all out of usage or unreachable while work waits). `hub status`, `hub agents`, `hub run` and the online hub show each one under "Can't work right now", with the reason, since when, the work waiting because of it, and how to fix it. One that lasts five minutes is sent to you once, as a hub question (it shows under "For you"); the hub marks that question answered by itself when it works again. An AI that is only out of usage isn't sent on its own, because that ends by itself at the reset; it counts toward "every AI at once".

### When Claude runs out of usage

Tell the hub who takes over, once: `hub agents order claude grok codex antigravity muse`.

To enable task-aware routing for the automated loop, add this section to
`~/.agent-hub/config.json`:

```json
{
  "routing": {
    "prefer": { "triage": ["muse"], "docs": ["claude", "codex"] },
    "maxUsedPercent": 90,
    "reservePercent": { "claude": 30 },
    "otherVendorReviewer": true
  }
}
```

With a routing section, triage and scan titles prefer Muse by default. The loop also
recognizes security, docs or documentation, installer or shell, refactor, and test
titles. Use `prefer.default` for kinds without a preference. Use an empty triage
list to disable its default preference.

When a threshold or reserve is configured, the loop reads the same usage windows
as `hub usage`. It skips agents above the threshold or at the reserve boundary
and ranks fallback runners by their tightest active usage window. Agents with
unknown usage stay eligible and follow runners with reported headroom. Explicit
assignments and rework stay with the assigned agent unless usage blocks it or
the usual fallback rules apply. Set `otherVendorReviewer` to `true` to prefer a
reviewer from a different vendor when available.
`hub run` shows the selection reason and reports tasks waiting on usage.

- **Near the limit:** hub's Claude Code status line shows your 5-hour and weekly usage. At 90% (95% weekly), Claude is told once to commit, push and hand off, and to tell you who's next.
- **Cut off anyway:** when Claude Code stops because of the usage limit, the hub marks Claude out until the limit resets and records a handoff, including any files it hadn't committed yet.
- **Background jobs that hit a limit (every AI):** when a job started by the hub ends with its AI's own usage-limit message (Codex, Antigravity, Grok, Muse or Claude), the hub treats it as a pause, not a failure. It marks that AI out until the limit resets (the time in the message, else the AI's own usage reading, else one hour), hands the task back to the queue for another AI, and doesn't count a failed run, so a task is never parked because an AI ran out of usage. The hub never retries around a limit: it waits for the reset or uses a different AI. The task's history says which AI hit its limit and until when.
- **In the next AI**, just say **continue**: it takes over Claude's task with the handoff. (In apps without these hooks, such as a Claude Desktop chat, say "Claude ran out of usage, continue" and the AI marks it out first, or run `hub out claude` yourself.)

### Headless sign-in guard

`hub doctor` includes a **Headless sign-in** section that checks each runner (`claude`, `codex`, `antigravity`, `grok`, `muse`) against Agent Hub's subscription-only rule:

- Reports whether each CLI is signed in with a subscription login (not an API key), using each CLI's own status command.
- Warns — and dispatch refuses to start that tool's jobs — when an API-key environment variable for that tool (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `META_API_KEY`) is set. Delegated jobs also run with a minimal allowlisted environment.
- Warns about unsafe auth storage using filesystem metadata such as symlinks,
  synced locations, POSIX ownership, and file permissions. Shows a separate
  warning for CI or cloud environments.
- Reports and skips the first PATH launcher if the location or launcher format
  fails verification. Run `hub doctor` after installing or updating an official CLI.
- Shows each runner's per-tool unattended switch (`hub may start unattended: yes/no`, defaulting to **on** for all five runners). Turn a runner off or back on with `hub agents unattended <ai> off|on` (saved under `unattended` in `~/.agent-hub/config.json`); dispatch skips any runner turned off.

#### Grok sign-in and model

Grok counts as signed in when `grok models` prints `You are logged in with grok.com.` or `You are logged in with cursor.com.` followed by a real model list (blank lines and a `Default model:` line are fine, and the `* ... (default)` entry can be anywhere in the list). A header with no list is not accepted. `hub doctor`, `hub agents` and dispatch all use this one parser.

Hub always runs Grok on an explicit model, never the CLI's own default. A cursor.com sign-in lists Claude, GPT, Gemini and other vendors' models and defaults to `auto-smart`, which could run a "Grok" job on another vendor's model (breaking the different-vendor reviewer rule and hiding usage). Hub passes `--model <model>` on every Grok job, taken from the shared `models.perAi` setting (`hub model set grok <model>`, see [docs/settings.md](docs/settings.md#models-shared)), else `agents.grok.model` in `~/.agent-hub/config.json` (default `grok-4.7`):

```json
{
  "agents": { "grok": { "model": "grok-4.7" } }
}
```

The model must start with `grok-` and be listed by `grok models`. Otherwise `hub doctor` shows a fix, and dispatch will not start Grok jobs.

### How much usage each AI has left

```bash
hub usage
```

One line per AI: how much of each usage window is used (5-hour, weekly...), when it resets (in your local time), how old the numbers are, and whether the hub has that AI marked out. `hub usage codex` shows one AI; `--json` gives the same as data; inside the AI tools it's the `hub_usage` tool. It never starts a model turn, so checking costs no usage. Each AI's numbers come from that AI's own supported source:

| AI | Where the numbers come from |
|---|---|
| Claude Code | hub's Claude Code status line, which saves the 5-hour and weekly numbers Claude Code gives it ([docs](https://code.claude.com/docs/en/statusline)). Known only after you've used Claude Code on this computer; the line shows how old they are. |
| OpenAI Codex | `codex app-server`, `account/rateLimits/read` ([docs](https://developers.openai.com/codex/app-server)) |
| Google Antigravity | `agy usage --json`, agy 1.5.22 or later. The CLI reports five-hour and weekly model-group quotas ([docs](https://antigravity.google/docs/cli/commands/usage/)) |
| Meta Muse Code | `muse usage --json`, Muse Code 1.4.13 or later ([docs](https://dev.meta.ai/docs/muse-code/subscriptions)). Muse sends nothing before your first use in a new window. |
| Grok Build | Best effort: `grok usage --json`, which Grok's guide documents only for its background-service ("daemon") setup. In the usual setup Grok says to use `/usage` inside grok, so hub shows it as not available and points there, or to grok.com > Settings > Usage ([docs](https://docs.x.ai/grok/faq)). |

When an AI's numbers aren't available, the line says why and where to look instead. (The reason is a fixed text, never the tool's own error output, which could contain a sign-in token.) The Antigravity and Muse JSON shapes are as seen from agy 1.5.22 and Muse Code 1.4.25.

### Claude Code hooks

`hub setup-agents` (run by the installer) also adds two small hooks to Claude Code's settings (`~/.claude/settings.json`; your own settings and hooks are kept):

- **When a session starts** in a hub project, Claude is shown the project's memory (decisions, gotchas, open findings and questions), the last handoff and what it has claimed.
- **Before it stops** with a task it has had claimed for a while, it's reminded once per session to finish it (`hub done`) or hand it off (`hub handoff`) and to record what it learned.

They never get in the way: outside hub projects, or if the database can't be reached, they do nothing.

The rules also ask every AI to start commit messages with the task ID and end them with a line like `Agent: claude@my-laptop`, so you can see which AI made each change.

## Help and checking your setup

- The [Hub command reference](docs/commands.md) lists every command and marks person-only actions.
- `hub help` lists commands in your terminal. The built-in guides cover these topics.
  - `hub help process` follows the Hub workflow from task to deploy.
  - `hub help project`: turn the hub on for a project, and do your first handoff between two AIs.
  - `hub help signin`: sign in to each AI app, GitHub and Google, and what to do when a sign-in expires.
- `hub version` shows which version you have; `hub update` updates just `hub` (the installer updates it too, along with everything else).
- `hub doctor` checks this computer and the current folder and lists what's ready and what's left, with the exact command for each item: the hub connection, GitHub, git, each AI app (installed? signed in?), the hub rules, Codex's internet access, the plugins, and whether this folder is a hub project. The installers finish by running it.

## Tasks and the shared knowledge base

**Planning rule.** Reject feature ideas outside Agent Hub's scope. Agent Hub dispatches jobs, enforces review gates, and routes work based on which AI has usage left. Firestore holds the hub's work records (tasks, phases, reviews, and handoffs) and its shared knowledge base (decisions, gotchas, findings, and questions available through `hub note` and `hub memory`).

Chat front ends, messaging channels, and personal-assistant memory that remembers chats and preferences over time, as in Hermes or OpenClaw, are outside that scope.

**Tasks** get readable IDs like `AH-0042` (a short code for the project, then a number) and move through phases:

`triage → planning → spec → design → dev → test → review → runbook → deploy → done` (or `cancelled`)

Each task follows a **workflow**, a named list of these steps that you can edit: `full`, `standard` (the default), `quick-fix`, `fast-track` and `research` are built in (`hub workflow list`). A task copies its workflow's steps when it is made, moves to its next step, and leaves one out only with a reason (`hub task skip`); any AI can move it up to a bigger workflow when it turns out bigger. No workflow can drop the review of code by a different company's AI, the person's merge or the person's deploy approval. Triage sorts a new task and picks its workflow; test checks the code against the spec, and code moves on only once its automatic tests (CI) pass. Each step has a done check its reviewer works to (`hub workflow steps`). Workflows are shared settings, the same on every computer; every setting has built-in help (`hub config help`, or the `hub_settings_help` tool). See [docs/settings.md](docs/settings.md#workflows-shared).

Each AI also has **primary roles**, the steps it is first choice for (Claude: code; Antigravity: plan, spec, design; Codex: review; Grok: test, runbook; Muse: triage, research, to start; `hub role list`, `hub role set <ai> <steps>`). Roles are preferences: the hub passes over an AI that is out of usage, near its reserve, not allowed that kind of job, or (for a review) the author or from the author's company for code, and among the rest it picks the one with the most usage left. See [docs/settings.md](docs/settings.md#roles-shared).

Each AI's **model and effort** for hub jobs is a setting too, for all its jobs or one step (`hub model list`, `hub model set claude opus --step review --effort high`). Only the AI's own company's models that its plan includes are accepted, and `hub doctor` checks them against each tool's model list. Bigger models and higher effort use the plan up faster. See [docs/settings.md](docs/settings.md#models-shared).

Once a month the hub can also ask one AI to **review how the workflows did** and suggest changes (off by default; `hub config set reports.monthlyReview <project>`). The hub builds the report from task history without any AI (`hub report workflows` shows any month's), files it as one research task, and the AI records its suggestions as questions for you. It never changes a setting itself. See [docs/settings.md](docs/settings.md#monthly-workflow-review-shared).

Tasks can go back (for example, a review sends it back to dev). Every change is logged with **which AI** did it, **in what role** (planner, spec-writer, designer, developer, reviewer, runbook-writer, deployer) and when. When an AI finishes its phase it moves the task on, and the task goes back in the queue for whichever AI takes the next step; `hub` points out when the same AI reviewed its own work.

```bash
hub task new "Add password reset" --details "Email link, 1 hour expiry" --priority 1
hub task board                                   # every task, by phase
hub task show AH-0001                            # details, links, full history
hub task priority AH-0001 1 --note "Blocks the release"  # Updates the linked GitHub issue label
hub task phase AH-0001 review --agent claude --note "ready for review"
hub task link AH-0001 pr https://github.com/you/app/pull/12
```

**Reviews.** Every phase's work (planning, spec, design, dev, runbook and deploy) is checked by a *different* AI before the task moves on (an AI can't review its own work, and isn't handed it to review). The reviewer gives a verdict:

- `pass`: accepted. A task waiting for review moves on by itself.
- `changes` (pass with changes): it goes back to its author to make the listed changes, then it moves on without a second review.
- `fail`: it goes back to its author to redo, and needs another review.

```bash
hub task review AH-0001 pass --agent codex
hub task review AH-0001 fail --agent codex --note "The link never expires"
hub task gates           # this project: are review gates on? (they are unless you turned them off)
```

With gates **on** (the default), moving a task on puts it in the queue for a reviewer, and it moves on once the review passes. Only you can turn them off (`hub task gates off`, in a terminal); then moving on without a review just gives a warning. No AI can skip a review: `--force` on `hub task phase`, `hub done` and `hub task review` is yours only, in a terminal, without `--agent`. Triage and research tasks in the planning phase make notes, not code, so they need no review. Each AI gets only the kinds of job in `agents.<ai>.kinds` (Muse Code: triage and research; see [settings](docs/settings.md#agentsaikinds)). In a code review (the `review` phase), `changes` or `fail` sends the task back to dev. The author's notes, the verdicts and who gave them are all in the task's history.

**The knowledge base** is shared memory for every AI. Entries have a type, belong to a project or to all projects (`--global`), can point at tasks, and keep their old versions when edited:

| Type | For | Extra |
|---|---|---|
| `decision` | what was decided and why | status: active, amended, reversed, expired; `--replaces <id>` amends an earlier one |
| `fact` | something true about the project or the world | `--confidence confirmed\|proposed\|unknown`, `--evidence "..." --method tested` |
| `finding` | a problem found but not fixed yet | `--severity high\|medium\|low`; status open, fixed, wontfix |
| `question` | something only you (or someone) can settle | answered with `hub note answer <id> "..."` |
| `gotcha`, `howto`, `runbook`, `reference`, `note` | everything else | |

Every time an AI starts (`hub start`) it's shown the project's decisions still in force, gotchas, open findings (high and medium) and open questions.

```bash
hub note "Use Firestore for the hub" --type decision --body "Free tier, no server." --task AH-0001
hub note "API allows 100 calls a minute" --type fact --evidence "429 after 100 calls" --method tested
hub note "No rate limit on login" --type finding --severity high
hub note "Which payment provider?" --type question
hub note answer n-abc12 "Stripe"
hub kb --type finding --status open              # this project's open findings
hub memory                                       # what every AI is shown at the start
hub note edit n-abc12 --status fixed             # changes it; the old version is kept
```

### Files a task points to: put them where every AI can read them

A spec, plan or other file a task needs must be in the project repository (`docs/specs/`, `docs/plans/`, through a pull request) or in the knowledge base (`hub note ... --task <id>`). A path on one computer, such as `~/.agent-hub/runs/specs/x.md`, `/home/...` or `C:\Users\...`, means nothing to an AI on another computer, and a denied read can end its job.

Hub checks for such paths when a task is written: the title and details (`hub add`, `hub task new`, `hub ask`, GitHub issue import), a link (`hub task link`), a history note (`hub task note`) and a handoff's next step (`hub handoff --next`). This is the same through the command line, the MCP tools and the online hub. Two settings in `~/.agent-hub/config.json` control it:

```json
{ "tasks": { "localPaths": "warn", "localPathsIgnore": ["~/.agent-hub/config.json"] } }
```

- `tasks.localPaths` (default `"warn"`):
  - `"warn"`: the write is saved and the result adds a `Note:` line naming the path.
  - `"refuse"`: a new task or a link that names such a path is refused and nothing is saved. Notes, handoffs and GitHub issue imports are still saved, with the note: they record what happened.
  - `"off"`: no check.
- `tasks.localPathsIgnore` (default `["~/.agent-hub/config.json"]`): paths that are fine to name, such as the settings file itself. Your list replaces the default, so keep `~/.agent-hub/config.json` in it. An entry ending in `/` covers everything in that folder. Home folders compare as `~`, so `~/x`, `$HOME/x`, `/home/<name>/x`, `/Users/<name>/x` and `C:\Users\<name>\x` are the same entry. `.` and `..` segments are collapsed before comparing (`~/notes/a/../b.md` is `~/notes/b.md`). Case is ignored only for paths written in Windows form (`C:\...`, `%USERPROFILE%\...`, `\\server\share`); POSIX paths stay case-sensitive. An entry that covers `~/` or `~/.agent-hub/runs/`, is inside `~/.agent-hub/runs/`, or climbs above `~` with `..` (such as `~/../x`) is refused, since those are the files this check is for. See `docs/specs/AH-0261-local-paths-normalizer.md`.

What counts: paths under `/home/`, `/Users/`, `/root`, `/tmp`, `/var/`, `/opt/`, `/mnt/`, `/srv/`; `~/`, `$HOME`, `%USERPROFILE%`; Windows drive paths (`C:\...`); network paths (`\\server\share\...`); and `file://` links. Web addresses (`https://...`), paths inside the repository (`docs/specs/x.md`) and `HEAD~1` don't count. In titles, details, notes and handoffs, text in `` `code` `` or a code block is skipped, so command examples are fine; a link is always checked in full.

The online hub has no `config.json`, so writes through it (for example from an AI connected to the online hub) always use the defaults: warn, and ignore `~/.agent-hub/config.json`.

`hub doctor` lists open tasks that name such paths under **Task files**:
- **Linked** (to do): a link that is a path on one computer. Move the file, then `hub task link <id> <kind> <new place>`.
- **Mentioned** (for information): a path in a task's title, details, a history note or its last handoff. The text view groups them by task and lists first, in full, the tasks naming a file only one computer has (another user's home folder, or `~/.agent-hub/runs`); `--json` lists every mention.

`hub doctor --json` gives both lists in full. A job whose task names such a path is told not to try to read it.

### Each AI tool in the knowledge base

`hub setup-agents` also adds an entry to the knowledge base for each AI tool (Claude Code, Codex, Antigravity, Grok Build, Muse Code): a link to its official docs, how it's installed and signed in, where it reads the hub, how to get a review from it, and its gotchas, so every AI can look the others up (`hub search "AI agent"`). Add your plan and account for each, once, from any computer:

```bash
hub kb agents --account you@example.com --plan "claude=Pro" --plan "codex=ChatGPT Plus" --plan "antigravity=Google AI Pro" --plan "grok=Super" --plan "muse=Free"
```

They're kept in your hub database only (not in this repository), appear in each tool's entry, and `hub agents` shows them next to who's available.

For triage-only work, use `hub task new "title" --kind triage` or `hub ask <ai> "job" --kind triage` for a one-off ask. These tasks can advance or close without review unless they have a PR, spec, runbook, or deploy link.

### GitHub issues

A project's tasks can be kept in step with its GitHub repository's issues, so you (and anyone you work with) can follow and change the work on GitHub:

```bash
hub github link                 # in the project folder: uses this folder's GitHub repository
hub github link you/app         # ...or say which one
```

- **Every task gets an issue** titled like `AH-0042: Add password reset`, labelled with its phase (`phase: dev`) and priority (`P1`). What happens to the task (phase changes, notes, links, handoffs) is posted on the issue as comments, saying which AI did it and in what role. Finishing a task closes its issue (cancelling closes it as "not planned"); moving it back reopens it.
- **Secrets and hidden text are kept out (AH-0115).** Before a task, note, handoff or link is stored, hub checks it for credentials (API keys, tokens, PEM private keys, passwords in URLs or connection strings, high-entropy tokens) and for hidden text (zero-width and bidirectional characters, invisible tag characters, HTML comments GitHub doesn't show, harness-style tags). By default it refuses the write and says which field holds what kind of finding, never the value. `hub config set guard.secrets redact` saves it with `[REDACTED]` instead, and `guard.hiddenText strip` removes hidden text; only a person can turn either `off`. Imported issues and comments are redacted and stripped rather than refused, and what hub shows AIs from the hub is labelled as data, not instructions. See [settings](docs/settings.md#guardsecrets).
- Hub wraps `@handles` in backticks when sending task text to GitHub so they display as text without notifying anyone. By default, only the destination repository owner's handle can mention someone. Set `github.mentionAllowlist` in `~/.agent-hub/config.json` to replace that default, for example `{ "github": { "mentionAllowlist": ["you", "release-team/maintainers"] } }`. Handles compare without regard to case and can include a leading `@`. Use `[]` to suppress every mention. `hub doctor` warns when it finds handles in the prose of open task notes, history, or handoffs.
- **Issues opened on GitHub become tasks** (when you link, and whenever an AI runs `hub start` or `hub github sync`). Closing or reopening an issue on GitHub closes or reopens its task, and people's comments on the issue are added to the task's history.
- GitHub sync automatically approves new issues authored by an `OWNER` or `COLLABORATOR`. On an approved task, new comments keep the task approved only if every new comment is from one of those roles. An untrusted comment already on a newly imported issue also requires approval. Trusted comments leave any existing approval requirement in place.
- Set `github.trustedAssociations` in `~/.agent-hub/config.json` to choose which of those two associations the computer trusts. The default is `["OWNER", "COLLABORATOR"]` and `[]` disables automatic approval. Issues by other authors, issues bound to existing tasks, reopens, and deploys require manual approval.
- `hub github status` shows the link and anything waiting to be sent; `hub github unlink` stops (nothing is deleted). `--no-github` on any command leaves GitHub alone that time.
- It uses each computer's own GitHub sign-in (`gh auth login`), so nothing extra to set up. If GitHub can't be reached, the hub command still works and the change is sent the next time.

### Export to GitHub

The knowledge base and task boards can be exported as Markdown files to a GitHub repository, so you can browse them there (or share them):

1. On GitHub, create an **empty, private** repository, for example `agent-hub-kb`.
2. Once, on your computer: `hub export setup critchie18/agent-hub-kb` (it downloads the repository to `~/agent-hub-kb`).
3. Any time: `hub export` writes everything, commits and pushes. (`--no-push` to keep it local.)

The repository gets a `README.md` index, `tasks/<project>/BOARD.md` (tasks by phase), one file per task with its full history, and `kb/<project>/<type>/...` one file per knowledge entry. These files are regenerated on every export, so change things with `hub`, not by editing them.

## Everyday use

You mostly just work as normal. The AIs run the hub commands themselves:

- **Starting:** the AI runs `hub start --agent claude`. It sees the last handoff and gets a task.
- **Stopping:** it runs `hub handoff ...` (not finished) or `hub done ...` (finished).
- **When one runs out of usage**, open the next tool in the same folder and say "continue". It reads the handoff and carries on.

Commands you might use yourself:

```bash
hub status
```
See this project's tasks, the last handoff, and who's out of usage.

```bash
hub add "Add a dark mode" --priority 1
```
Add work for the AIs. Priorities: 1 = high, 2 = normal, 3 = low.

```bash
hub out claude --until "tomorrow 9am"
```
Note that an AI is out of usage. Also accepts `3pm`, `2h`, `90m`.

```bash
hub usage
```
How much of each AI's usage limit is used, and when it resets.

```bash
hub search "pricing"
```
Search everyone's research notes.

`hub help` lists everything. Add `--json` to any command for machine-readable output.

## Good to know

- **Projects** are named after the folder you're in, so `~/code/my-app` is the project `my-app`. Use `--project <name>` to pick one explicitly, for example for research that isn't tied to a folder.
- **Research notes** are shared across all projects, so `hub search` finds a note no matter which project it was saved from.
- **Running several AIs at once** is safe for tasks, but two AIs shouldn't edit the same files at the same time. Give them different projects or different tasks.
- **Several computers:** run the one-command installer on each one, signing in with the same Google account. Everything is shared through the database.
- **Settings** (optional, set as environment variables): `HUB_AGENT` sets a default agent name. `HUB_STALE_HOURS` changes when abandoned tasks are released (default 6). `HUB_PROJECT` sets a default project.

## For developers

- `npm test` runs the logic tests. They clear `HUB_AGENT` first, so they give the same result inside a hub job (AH-0206).
- `test/guard.test.js` (part of `npm test`) covers the write-time secret and hidden-text guard (AH-0115): a key, a token, a PEM key, a URL password and hidden characters are refused, redacted or stripped, and messages never echo them. Its fixtures are fake values assembled at run time, so the repository never holds a key-shaped string; keep it that way when adding cases.
- `npm run test:emulator` runs the full suite against a local Firestore emulator. It needs `firebase-tools` and Java.
- GitHub runs the tests on Windows, Linux and Mac (Node 20, 24 and 26) for every change, and runs both installers on real Windows and fresh Ubuntu, Debian and Fedora on every installer change and weekly; see the Actions tab.
- Code lives in `src/`: `store.js` (database logic), `cli.js` (commands), `protocol.js` (the agents' rules) and `guard.js` (the secret and hidden-text guard).
- Code copied or adapted from other projects is listed, with its license, in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Only MIT, Apache-2.0 or BSD code may be added, never GPL or unclear licenses.
- Collections: `tasks`, `handoffs`, `notes`, `agents`, `projects`. No custom indexes are needed.
