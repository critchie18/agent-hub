# Hub command reference

<!-- Generated from src/commands.js by node scripts/generate-command-reference.js. -->

Run `hub help` for the same command list in your terminal. Square brackets indicate optional arguments. Aliases accept the same arguments as the listed command.

Use `--project <name>` to select a project, `--agent <name>` or `HUB_AGENT` to identify an agent, and `--json` for supported machine-readable output. Use `--no-github` to skip GitHub syncing for a command.

## Help and setup

| Command | Description |
| --- | --- |
| `hub help` | List available commands. Also available as `hub --help`, `hub -h`. |
| `hub help process` | Follow the hub workflow, from task to deploy. |
| `hub help project` | Turn the hub on for a project, and your first handoff between two AIs. |
| `hub help signin` | Sign in to each AI app, GitHub and Google (and what to do when one expires). |
| `hub version` | Show the installed Hub version. Also available as `hub --version`, `hub -v`. |
| `hub doctor` | Check this computer and project and report what needs attention. |
| `hub update` | Update the local Hub installation. |
| `hub update all` | Update the local Hub and then the online Hub. Also available as `hub update --all`. |
| `hub init` | Test the configured database connection. |
| `hub init <firebase-project-id>` | Connect this computer to Firebase using your Google sign-in. |
| `hub init --key <downloaded-key.json>` | Connect this computer to Firebase using a downloaded key file. |
| `hub setup-project` | Add the Hub instructions for agents in the current project. |
| `hub setup-agents` | Install global agent instructions, MCP tools, and supported hooks. |
| `hub protocol [--agent <name>]` | Print the rules that agents follow. |

## Start, finish, and hand off work

| Command | Description |
| --- | --- |
| `hub start --agent <name>` | Check in, see the last handoff and project memory, and get a task. |
| `hub done <id> --agent <name> [--summary "..."] [--force]` | Finish a task with a summary, subject to review gates. Only the person can use --force (in a terminal, without --agent). |
| `hub handoff --agent <name> --summary "..." [--next "..."] [--task <id>] [--files a,b]` | Save progress and next steps, and return claimed work to the queue. |
| `hub last [--all] [--limit <n>]` | Show recent handoffs for this project or all projects. |
| `hub status` | Show project work, live jobs, usage pauses, and deploys. |

## Tasks and reviews

| Command | Description |
| --- | --- |
| `hub task new "title" [--details "..."] [--priority 0\|1\|2\|3] [--phase <phase>] [--kind triage] [--size <size>] [--labels a,b] [--cloud-build] [--builder <ai>] [--follow-up-of <id>] [--role <role>]` | Create a task, starting in planning by default (or the first phase for its size when phases.bySize is set). Also available as `hub add`, `hub task add`. |
| `hub ask <ai> "job" [--details "..."] [--kind triage] [--priority 0\|1\|2\|3] [--phase <phase>] [--no-run]` | Assign a job to another AI and request a local start unless --no-run is set. |
| `hub task board [--all]` | List tasks by phase. Also available as `hub task`, `hub task list`. |
| `hub task show <id>` | Show a task's details, links, and history. |
| `hub show <task-or-note-id>` | Show a task or knowledge entry in full. |
| `hub task approve <id> [deploy] [--note "..."]` | Approve a GitHub task for work or approve a task for deployment. **Person only, with interactive confirmation.** |
| `hub task priority <id> 0\|1\|2\|3 [--agent <name>] [--role <role>] [--note "..."]` | Change the priority of a task. |
| `hub task phase <id> <phase> --agent <name> [--role <role>] [--note "..."] [--keep] [--force]` | Move a task to a phase, subject to review gates. Only the person can use --force (in a terminal, without --agent). Also available as `hub task move`. |
| `hub task note <id> "what happened" --agent <name> [--role <role>]` | Add a note to a task's history. |
| `hub task link <id> <kind> <url-or-path> [--builder <ai>]` | Attach a related link, such as a PR, spec, runbook, or deploy. |
| `hub tasks [--done] [--all] [--limit <n>]` | List open tasks, or finished tasks with --done. |
| `hub claim [<id>] --agent <name> [--role <role>] [--force]` | Claim a specific task or the next available task. |
| `hub release <id> --agent <name>` | Release a claimed task back to the queue. |
| `hub task review <id> pass\|changes\|fail --agent <name> [--note "..."] [--then <phase>] [--force]` | Record a passing review, request changes, or return work for a redo and another review. With --force (the person only, in a terminal, without --agent) the person records a verdict no AI may give. |
| `hub task gates [on\|off]` | Show or change whether work must pass review before moving on. On unless the person turns them off (off: the person only, in a terminal). |
| `hub task reviewers [phase=agent ...]` | Show or set the reviewer for each phase, or clear an assignment with phase=. |
| `hub review-reset <ai>` | Clear an AI's review failure breaker. **Person only, from an interactive terminal.** |

## Automated loop and settings

| Command | Description |
| --- | --- |
| `hub project` | List this computer's project folders. |
| `hub project move <project> <new folder>` | Move a project's working folder on this computer and update the hub's record of it. **Person only.** |
| `hub loop status` | Show whether the project loop is enabled and whether this computer is paused. Also available as `hub loop`. |
| `hub loop on` | Enable automatic jobs for this project. |
| `hub loop off` | Disable new automatic jobs for this project. |
| `hub run [--all]` | Start eligible queued jobs and show why other tasks are waiting. |
| `hub run <id>` | Start just the named task, even with the project loop off. **Person only by default, unless run.agentsMayStartOne is enabled.** |
| `hub deployed <id> "what went live" --agent <name>` | Record a deployment for the task and show it in hub status. |
| `hub pause ["why"]` | Pause new jobs on this computer while running jobs finish. |
| `hub resume` | Resume automatic job starts on this computer. |
| `hub tick [--interval <seconds>]` | Run one maintenance pass to sync, reap expired runs, dispatch jobs, and record a heartbeat. |
| `hub daemon start [--interval <seconds>]` | Start background maintenance ticks (every 60 seconds by default). |
| `hub daemon stop` | Stop the local background daemon after its current pass. |
| `hub daemon status` | Show local daemon status and the latest heartbeat. Also available as `hub daemon`. |
| `hub daemon setup` | Print instructions for scheduling the daemon at login or startup. |
| `hub daemon run [--interval <seconds>]` | Run the daemon in the foreground for a scheduler. |
| `hub config list` | List supported local settings and their values. Also available as `hub config`. |
| `hub config get <key>` | Read a supported local setting. |
| `hub config set <key> <value>` | Set a supported local setting. **Person only in an interactive terminal when raising an AI's parallel cap to 2.** |
| `hub config unset <key>` | Restore the default value of a supported local setting. |

## Knowledge base

| Command | Description |
| --- | --- |
| `hub note "title" [--body "..."] [--type <type>] [--tags a,b] [--source <url>] [--task <id>] [--global] [--confidence <level>] [--evidence "..."] [--method <method>] [--severity <level>] [--status <status>] [--replaces <note-id>]` | Save a knowledge entry, such as a decision, finding, or question. |
| `hub note answer <note-id> ["the answer"] [--settled-by <note-id>]` | Answer a question with text, a link to the note that settled it, or both. |
| `hub note edit <note-id> [--title "..."] [--body "..."] [--type <type>] [--tags a,b] [--status <status>] [--confidence <level>] [--evidence "..."] [--method <method>] [--severity <level>]` | Update a note while keeping its previous version. |
| `hub search "words" [--limit <n>]` | Search notes across projects, or narrow the search with --project. |
| `hub kb [--type <type>] [--status <status>] [--all] [--limit <n>]` | List knowledge entries for this project and global entries, or list all projects. |
| `hub kb agents [--plan "ai=plan" ...] [--account <email>]` | Add or update shared AI tool profiles and optional plan and account information. |
| `hub memory` | Show active decisions, gotchas, open findings, and open questions. |
| `hub notes [--limit <n>]` | Show recent notes across projects, or filter them with --project. |

## GitHub issues and export

| Command | Description |
| --- | --- |
| `hub github link [owner/repo] [--no-import] [--dry-run]` | Link a repository to this project, or preview issue and task changes. |
| `hub github sync [--no-import]` | Sync tasks and issues for the linked repository. |
| `hub github status` | Show the linked repository, sync status, and pending updates. Also available as `hub github`. |
| `hub github unlink` | Unlink the repository and keep existing issues and tasks. |
| `hub export setup <owner/repo> [--to <folder>]` | Connect a private GitHub repository for Markdown exports. |
| `hub export [--no-push] [--to <folder>]` | Write knowledge and task boards as Markdown, with Git commit and push for a Git destination. |

## Online Hub and agent integrations

| Command | Description |
| --- | --- |
| `hub online setup [--region <region>]` | Deploy the online Hub to Cloud Run and show how apps can connect. |
| `hub online update [--region <region>]` | Update the online Hub to this computer's Hub version. |
| `hub online status` | Show the online Hub address and connection instructions. Also available as `hub online`. |
| `hub online passcode [--keep]` | Rotate the online Hub passcode and sign out apps unless --keep is set. |
| `hub online token --agent <name> [--note "..."]` | Create a fixed token for an app that authenticates with a header. |
| `hub online signout` | Sign all apps out of the online Hub. |
| `hub online off` | Remove the online service and keep the Hub data. |
| `hub serve` | Start the online Hub server used by the Cloud Run container. |
| `hub broker` | Start the job broker (jobs.brokerSocket) that runs hub commands for AI jobs running as their own user (AH-0241). |
| `hub mcp [--agent <name>] [--desktop]` | Serve Hub tools over MCP on standard input and output. |
| `hub statusline` | Show usage in the Claude Code status line and save a local usage snapshot. |
| `hub hook session-start` | Provide project memory when a Claude Code session starts. |
| `hub hook stop` | Remind Claude Code to hand off or finish claimed work before stopping. |
| `hub hook stop-failure` | Record a Claude Code usage-limit interruption and save a handoff. |

## Installer tools

| Command | Description |
| --- | --- |
| `hub tools list` | Show which tools are enabled and installed on this computer. Also available as `hub tools`, `hub tools ls`. |
| `hub tools on <name> [...]` | Enable tools for subsequent installer runs. |
| `hub tools off <name> [...]` | Disable tools for subsequent installer runs. |
| `hub tools add <name> [--winget <id>] [--apt <pkgs>] [--dnf <pkgs>] [--npm <pkg>] [--uv <pkg>] [--script-windows <url>] [--script-linux <url>] [--command <cmd>] [--description "..."] [--off]` | Add a custom tool to the installer catalog for this computer. |
| `hub tools remove <name>` | Remove a custom tool from this computer's installer catalog. Also available as `hub tools rm`. |

## Agents and usage limits

| Command | Description |
| --- | --- |
| `hub out <name> [--until 3pm\|2h\|"tomorrow 9am"] [--note "..."]` | Mark an agent out of usage until a reset time or until hub back. |
| `hub back <name>` | Mark an agent available again. |
| `hub agents` | List agents, their usage availability, and local runner status. |
| `hub agents order [<ai> ...]` | Show or set the order of agents that take over when one runs out of usage. |
| `hub agents unattended [<ai> on\|off]` | Show or set which tools the Hub may start unattended on this computer. |
| `hub signin [<ai> ...] [--user <name>] [--json]` | Check each AI's subscription sign-in, as you or as the AI account (--user). |
| `hub usage [<name> ...] [--json]` | Show usage limits and reset times from supported sources for each AI. |

See [settings.md](settings.md) for local settings and the [README](../README.md#everyday-use) for workflow examples.
