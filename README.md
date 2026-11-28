# Agent Hub

A shared memory for all your AI tools (Claude, Google Antigravity, OpenAI Codex, Grok, Muse, or any other). When one runs out of usage, another picks up exactly where it stopped.

They share one database (Google Firestore) through a small command called `hub`. No AI is "in charge": each one checks the hub when it starts and updates it before it stops, so any of them can carry on alone.

## What it keeps track of

| | What's stored | What it's for |
|---|---|---|
| **Tasks** | The job, its project, its priority, which AI has it | An AI claims a task, so two never work on the same one. That makes it safe to run several at once. |
| **Handoffs** | What was done, what's next | The next AI continues the work instead of starting over. Half-finished tasks are picked up first. |
| **Notes** | Research findings, sources, tags | One searchable library shared by every project and every AI |
| **Usage** | Which AI is out of usage, and until when | Shows you which tool to open next |

If an AI gets cut off mid-task without handing off, its task is released automatically after 6 hours and any other AI can take it over.

## One-time setup (about 20 minutes)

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

### Linux: one command does steps 2 to 4

On Linux (Ubuntu, Debian, Fedora and similar), a script installs everything, signs you in and connects:

1. On the Linux computer, open https://github.com/critchie18/agent-hub/blob/main/install.sh in a browser where you're signed in to GitHub, and click the **Download raw file** button (the down-arrow icon near the top right of the file).
2. Open a terminal and run (use your own project ID):
   ```bash
   bash ~/Downloads/install.sh agent-hub-rsc
   ```

It asks for your password when it installs system packages. Because the repository is private, it may also ask you to sign in to GitHub once, with a code in your browser. It is safe to run again if anything is interrupted. When it says **Done!**, open a new terminal, then go to step 5.

### 2. Install the tools (on each computer)

Works on **Windows, Linux and Mac**. You need three programs. To check whether you already have each one, open a terminal (on Windows: PowerShell) and type the command shown:

| Program | Check | Get it |
|---|---|---|
| **Node.js** 20 or newer | `node --version` | https://nodejs.org (the LTS version) |
| **Git** | `git --version` | Windows: https://git-scm.com/download/win. Linux: e.g. `sudo apt install git` |
| **Google Cloud CLI** | `gcloud --version` | https://cloud.google.com/sdk/docs/install. Windows has a normal installer; Linux and Mac have step-by-step instructions on that page. |

After installing, close the terminal and open a new one so it finds the new programs.

### 3. Sign in to Google (on each computer)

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

### 4. Install the `hub` command and connect (on each computer)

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

**Codex:** by default, Codex blocks internet access for the commands it runs, and `hub` needs the internet to reach the database. Add these lines to Codex's settings file (create it if it doesn't exist), or ask Codex to do it for you. The file is `~/.codex/config.toml` on Linux and Mac, and `C:\Users\<you>\.codex\config.toml` on Windows.

```toml
[sandbox_workspace_write]
network_access = true
```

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
hub search "pricing"
```
Search everyone's research notes.

`hub help` lists everything. Add `--json` to any command for machine-readable output.

## Good to know

- **Projects** are named after the folder you're in, so `~/code/my-app` is the project `my-app`. Use `--project <name>` to pick one explicitly, for example for research that isn't tied to a folder.
- **Research notes** are shared across all projects, so `hub search` finds a note no matter which project it was saved from.
- **Running several AIs at once** is safe for tasks, but two AIs shouldn't edit the same files at the same time. Give them different projects or different tasks.
- **Several computers:** do steps 2 to 4 on each one, signing in with the same Google account. Everything is shared through the database.
- **Settings** (optional, set as environment variables): `HUB_AGENT` sets a default agent name. `HUB_STALE_HOURS` changes when abandoned tasks are released (default 6). `HUB_PROJECT` sets a default project.

## For developers

- `npm test` runs the logic tests.
- `npm run test:emulator` runs the full suite against a local Firestore emulator. It needs `firebase-tools` and Java.
- GitHub runs both on Windows, Linux and Mac (Node 20 and 24) for every change; see the Actions tab.
- Code lives in `src/`: `store.js` (database logic), `cli.js` (commands) and `protocol.js` (the agents' rules).
- Collections: `tasks`, `handoffs`, `notes`, `agents`, `projects`. No custom indexes are needed.
