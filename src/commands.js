import { TOPICS } from './guides.js';
import { KNOWN_AGENTS } from './protocol.js';

// Each row is [command, arguments, description, { aliases, access }].
// Keep command names separate from their arguments so tests can check the CLI's routes.
export const COMMAND_GROUPS = [
  ['Help and setup', [
    ['help', '', 'List available commands.', { aliases: ['--help', '-h'] }],
    ...Object.entries(TOPICS).map(([name, { summary }]) => [
      `help ${name}`, '', summary[0].toUpperCase() + summary.slice(1) + '.',
    ]),
    ['version', '', 'Show the installed Hub version.', { aliases: ['--version', '-v'] }],
    ['doctor', '', 'Check this computer and project and report what needs attention.'],
    ['update', '', 'Update the local Hub installation.'],
    ['update all', '', 'Update the local Hub and then the online Hub.', { aliases: ['update --all'] }],
    ['init', '', 'Test the configured database connection.'],
    ['init', '<firebase-project-id>', 'Connect this computer to Firebase using your Google sign-in.'],
    ['init', '--key <downloaded-key.json>', 'Connect this computer to Firebase using a downloaded key file.'],
    ['setup-project', '', 'Add the Hub instructions for agents in the current project.'],
    ['setup-agents', '', 'Install global agent instructions, MCP tools, and supported hooks.'],
    ['protocol', '[--agent <name>]', 'Print the rules that agents follow.'],
  ]],
  ['Start, finish, and hand off work', [
    ['start', '--agent <name>', 'Check in, see the last handoff and project memory, and get a task.'],
    ['done', '<id> --agent <name> [--summary "..."] [--force]', 'Finish a task with a summary, subject to review gates. Only the person can use --force (in a terminal, without --agent).'],
    ['handoff', '--agent <name> --summary "..." [--next "..."] [--task <id>] [--files a,b]', 'Save progress and next steps, and return claimed work to the queue.'],
    ['last', '[--all] [--limit <n>]', 'Show recent handoffs for this project or all projects.'],
    ['status', '', 'Show project work, live jobs, usage pauses, and deploys.'],
  ]],
  ['Tasks and reviews', [
    ['task new', '"title" [--details "..."] [--priority 0|1|2|3] [--phase <phase>] [--kind triage] [--workflow <name>] [--skip plan,spec] [--skip-why "..."] [--goes-live|--no-goes-live] [--size <size>] [--labels a,b] [--cloud-build] [--builder <ai>] [--follow-up-of <id>] [--role <role>]', 'Create a task. It follows a workflow (hub workflow list): the one asked for, else the default, and always full for the topics in workflows.forced. It starts at its first step.', { aliases: ['add', 'task add'] }],
    ['ask', '<ai> "job" [--details "..."] [--kind triage] [--priority 0|1|2|3] [--phase <phase>] [--no-run]', 'Assign a job to another AI and request a local start unless --no-run is set.'],
    ['task board', '[--all]', 'List tasks by phase.', { aliases: ['task', 'task list'] }],
    ['task show', '<id>', "Show a task's details, links, and history."],
    ['show', '<task-or-note-id>', 'Show a task or knowledge entry in full.'],
    ['task approve', '<id> [deploy] [--note "..."]', 'Approve a GitHub task for work or approve a task for deployment.', { access: 'Person only, with interactive confirmation' }],
    ['task priority', '<id> 0|1|2|3 [--agent <name>] [--role <role>] [--note "..."]', 'Change the priority of a task.'],
    ['task phase', '<id> <phase> --agent <name> [--role <role>] [--note "..."] [--keep] [--force]', 'Move a task to a phase, subject to review gates. Only the person can use --force (in a terminal, without --agent).', { aliases: ['task move'] }],
    ['task workflow', '<id> [<workflow>] [--agent <name>] [--note "..."]', "Show a task's workflow, or move it to another. Any AI can move a task up to a bigger workflow; it goes back to the first step it missed. Moving to a lighter one is for the person (in a terminal, without --agent)."],
    ['task skip', '<id> <step> [--agent <name>] --note "why"', 'Leave a step still ahead out of a task. An AI must say why (the next reviewer checks it). Review of code can never be skipped.'],
    ['task ci', '<id>', "Read the automatic tests (CI) on the task's pull request from GitHub and record them. With workflows.requireCi on, a task leaves test, or moves past review, only once they pass; hub task phase and hub done check them first by themselves."],
    ['task live', '<id> on|off [--agent <name>]', "Whether the task's change goes live, which decides if its runbook and deploy steps run. Every deploy still waits for the person's OK."],
    ['task note', '<id> "what happened" --agent <name> [--role <role>]', "Add a note to a task's history."],
    ['task link', '<id> <kind> <url-or-path> [--builder <ai>]', 'Attach a related link, such as a PR, spec, runbook, or deploy.'],
    ['tasks', '[--done] [--all] [--limit <n>]', 'List open tasks, or finished tasks with --done.'],
    ['claim', '[<id>] --agent <name> [--role <role>] [--force]', 'Claim a specific task or the next available task.'],
    ['release', '<id> --agent <name>', 'Release a claimed task back to the queue.'],
    ['task review', '<id> pass|changes|fail --agent <name> [--note "..."] [--then <phase>] [--force]', 'Record a passing review, request changes, or return work for a redo and another review. With --force (the person only, in a terminal, without --agent) the person records a verdict no AI may give.'],
    ['task gates', '[on|off]', 'Show or change whether work must pass review before moving on. On unless the person turns them off (off: the person only, in a terminal).'],
    ['task reviewers', '[phase=agent ...]', 'Show or set the reviewer for each phase, or clear an assignment with phase=.'],
    ['review-reset', '<ai>', "Clear an AI's review failure breaker.", { access: 'Person only, from an interactive terminal' }],
  ]],
  ['Automated loop and settings', [
    ['project', '', "List this computer's project folders."],
    ['project move', '<project> <new folder>', "Move a project's working folder on this computer and update the hub's record of it.", { access: 'Person only' }],
    ['project forget', '<project>', "Forget this computer's folder entry for a project, for example a leftover one whose folder is gone. Never touches the folder or the project's tasks; refused while a job for it runs here.", { access: 'Person only' }],
    ['loop status', '', 'Show whether the project loop is enabled and whether this computer is paused.', { aliases: ['loop'] }],
    ['loop on', '', 'Enable automatic jobs for this project.'],
    ['loop off', '', 'Disable new automatic jobs for this project.'],
    ['run', '[--all]', 'Start eligible queued jobs and show why other tasks are waiting.'],
    ['run', '<id>', 'Start just the named task, even with the project loop off.', { access: 'Person only by default, unless run.agentsMayStartOne is enabled' }],
    ['deployed', '<id> "what went live" --agent <name>', 'Record a deployment for the task and show it in hub status.'],
    ['pause', '["why"]', 'Pause new jobs on this computer while running jobs finish.'],
    ['resume', '', 'Resume automatic job starts on this computer.'],
    ['tick', '[--interval <seconds>]', 'Run one maintenance pass to sync, reap expired runs, dispatch jobs, and record a heartbeat.'],
    ['daemon start', '[--interval <seconds>]', 'Start background maintenance ticks (every 60 seconds by default).'],
    ['daemon stop', '', 'Stop the local background daemon after its current pass.'],
    ['daemon status', '', 'Show local daemon status and the latest heartbeat.', { aliases: ['daemon'] }],
    ['daemon setup', '', 'Print instructions for scheduling the daemon at login or startup.'],
    ['daemon run', '[--interval <seconds>]', 'Run the daemon in the foreground for a scheduler.'],
    ['config list', '', "List every setting and its value: this computer's and the shared ones in the hub database.", { aliases: ['config'] }],
    ['config help', '[<key>]', 'What each setting does, its allowed values, default, current value, where it is kept and who may change it.'],
    ['config get', '<key>', 'Read a setting.'],
    ['config set', '<key> <value> [--asked-by "..."] [--note "..."]', 'Change a setting (shared ones reach every computer). Changes are recorded with who made them.', { access: 'Loosening a protection (hub config help shows which) needs the person, in an interactive terminal' }],
    ['config unset', '<key>', 'Restore the default value of a setting.'],
    ['config history', '[<key>]', 'Recent changes to shared settings: who, who asked, old and new value.'],
    ['workflow list', '', 'The workflow table: each workflow and its steps, the default, and the topics that always use full.', { aliases: ['workflow'] }],
    ['workflow show', '<name>', 'One workflow and its steps.'],
    ['workflow steps', '', 'What each step does, what it produces and its done check (the workflows.steps setting), and whether CI must pass (workflows.requireCi).'],
    ['workflow set', '<name> <steps> [--description "..."]', 'Add or change a workflow, e.g. hub workflow set hotfix code,review. Steps: plan, spec, design, code, review, runbook?, deploy?. A workflow with code always has review.'],
    ['workflow remove', '<name>', 'Remove a workflow (not the default, and not full while topics force it).'],
    ['workflow default', '<name>', 'The workflow a task follows when nobody picked one.'],
    ['role list', '', 'Each AI\'s primary roles (the steps it is first choice for), the kinds of job it may take, and roles.whenBusy.', { aliases: ['role'] }],
    ['role set', '<ai> <steps>', 'Set an AI\'s primary roles, e.g. hub role set antigravity plan,spec,design ("none" for none). Roles are preferences: an AI out of usage is passed over.'],
    ['model list', '', 'The model and effort each AI uses for hub jobs, per step where set, and models.whenLimited.', { aliases: ['model'] }],
    ['model set', '<ai> <model|default> [--effort <level>|default] [--step <step>] [--when-out]', 'Choose an AI\'s model or effort, for every job or one step, e.g. hub model set claude opus --step review --effort high. Only its own company\'s plan models. --when-out: Antigravity\'s model for while its Gemini allowance is used up, one of its plan\'s Claude models (hub model set antigravity claude-opus-5-5-high --when-out).'],
    ['report workflows', '[--month YYYY-MM] [--project <name>]', 'How each workflow did in a month (last month by default, UTC): tasks finished, work sent back, steps skipped, time taken, AI turns. Uses no AI. reports.monthlyReview files it monthly for an AI to suggest changes.', { aliases: ['report'] }],
  ]],
  ['Knowledge base', [
    ['note', '"title" [--body "..."] [--type <type>] [--tags a,b] [--source <url>] [--task <id>] [--global] [--confidence <level>] [--evidence "..."] [--method <method>] [--severity <level>] [--status <status>] [--replaces <note-id>]', 'Save a knowledge entry, such as a decision, finding, or question.'],
    ['note answer', '<note-id> ["the answer"] [--settled-by <note-id>]', 'Answer a question with text, a link to the note that settled it, or both.'],
    ['note edit', '<note-id> [--title "..."] [--body "..."] [--type <type>] [--tags a,b] [--status <status>] [--confidence <level>] [--evidence "..."] [--method <method>] [--severity <level>]', 'Update a note while keeping its previous version.'],
    ['search', '"words" [--limit <n>]', 'Search notes across projects, or narrow the search with --project.'],
    ['kb', '[--type <type>] [--status <status>] [--all] [--limit <n>]', 'List knowledge entries for this project and global entries, or list all projects.'],
    ['kb agents', '[--plan "ai=plan" ...] [--account <email>]', 'Add or update shared AI tool profiles and optional plan and account information.'],
    ['memory', '', 'Show active decisions, gotchas, open findings, and open questions.'],
    ['notes', '[--limit <n>]', 'Show recent notes across projects, or filter them with --project.'],
  ]],
  ['GitHub issues and export', [
    ['github link', '[owner/repo] [--no-import] [--dry-run]', 'Link a repository to this project, or preview issue and task changes.'],
    ['github sync', '[--no-import]', 'Sync tasks and issues for the linked repository.'],
    ['github status', '', 'Show the linked repository, sync status, and pending updates.', { aliases: ['github'] }],
    ['github unlink', '', 'Unlink the repository and keep existing issues and tasks.'],
    ['export setup', '<owner/repo> [--to <folder>]', 'Connect a private GitHub repository for Markdown exports.'],
    ['export', '[--no-push] [--to <folder>]', 'Write knowledge and task boards as Markdown, with Git commit and push for a Git destination.'],
  ]],
  ['Online Hub and agent integrations', [
    ['online setup', '[--region <region>]', 'Deploy the online Hub to Cloud Run and show how apps can connect.'],
    ['online update', '[--region <region>]', "Update the online Hub to this computer's Hub version."],
    ['online status', '', 'Show the online Hub address and connection instructions.', { aliases: ['online'] }],
    ['online passcode', '[--keep]', 'Rotate the online Hub passcode and sign out apps unless --keep is set.'],
    ['online token', '--agent <name> [--note "..."]', 'Create a fixed token for an app that authenticates with a header.'],
    ['online signout', '', 'Sign all apps out of the online Hub.'],
    ['online off', '', 'Remove the online service and keep the Hub data.'],
    ['serve', '', 'Start the online Hub server used by the Cloud Run container.'],
    ['broker', '', 'Start the job broker (jobs.brokerSocket) that runs hub commands for AI jobs running as their own user (AH-0241).'],
    ['mcp', '[--agent <name>] [--desktop]', 'Serve Hub tools over MCP on standard input and output.'],
    ['statusline', '', 'Show usage in the Claude Code status line and save a local usage snapshot.'],
    ['hook session-start', '', 'Provide project memory when a Claude Code session starts.'],
    ['hook stop', '', 'Remind Claude Code to hand off or finish claimed work before stopping.'],
    ['hook stop-failure', '', 'Record a Claude Code usage-limit interruption and save a handoff.'],
  ]],
  ['Installer tools', [
    ['tools list', '', 'Show which tools are enabled and installed on this computer.', { aliases: ['tools', 'tools ls'] }],
    ['tools on', '<name> [...]', 'Enable tools for subsequent installer runs.'],
    ['tools off', '<name> [...]', 'Disable tools for subsequent installer runs.'],
    ['tools add', '<name> [--winget <id>] [--apt <pkgs>] [--dnf <pkgs>] [--npm <pkg>] [--uv <pkg>] [--script-windows <url>] [--script-linux <url>] [--command <cmd>] [--description "..."] [--off]', 'Add a custom tool to the installer catalog for this computer.'],
    ['tools remove', '<name>', "Remove a custom tool from this computer's installer catalog.", { aliases: ['tools rm'] }],
  ]],
  ['Agents and usage limits', [
    ['out', '<name> [--until 3pm|2h|"tomorrow 9am"] [--note "..."]', 'Mark an agent out of usage until a reset time or until hub back.'],
    ['back', '<name>', 'Mark an agent available again.'],
    ['agents', '', 'List agents, their usage availability, and local runner status.'],
    ['agents order', '[<ai> ...]', 'Show or set the order of agents that take over when one runs out of usage.'],
    ['agents unattended', '[<ai> on|off]', 'Show or set which tools the Hub may start unattended on this computer.'],
    ['signin', '[<ai> ...] [--user <name>] [--json]', 'Check each AI\'s subscription sign-in, as you or as the AI account (--user).'],
    ['usage', '[<name> ...] [--json]', 'Show usage limits and reset times from supported sources for each AI.'],
  ]],
];

function usage(command, args) {
  return args ? `hub ${command} ${args}` : `hub ${command}`;
}

export function renderHelp() {
  const groups = COMMAND_GROUPS.map(([title, commands]) => [
    `${title}:`,
    ...commands.map(([command, args, description, { aliases, access } = {}]) => {
      const help = [description, aliases && `(also ${aliases.map((alias) => `hub ${alias}`).join(', ')})`, access && `(${access})`]
        .filter(Boolean).join(' ');
      const syntax = usage(command, args);
      return syntax.length <= 48 ? `  ${syntax.padEnd(50)}${help}` : `  ${syntax}\n    ${help}`;
    }),
  ].join('\n'));
  return [
    'hub - a shared database so several AI agents can take turns on the same work',
    ...groups,
    'Options: --project <name> (default: this folder\'s name), --json for supported output, --agent (or set HUB_AGENT).\n' +
      'Use --no-github to skip GitHub syncing for a command.\n' +
      'For a custom vendor installation, set agents.<agent>.installRoots in ~/.agent-hub/config.json. See hub help signin.\n' +
      `Agent names: ${KNOWN_AGENTS.join(', ')} (any other lowercase name works too).`,
  ].join('\n\n');
}

export function renderCommandReference() {
  const code = (value) => '`' + value.replaceAll('|', '\\|') + '`';
  const groups = COMMAND_GROUPS.map(([title, commands]) => [
    `## ${title}`,
    '',
    '| Command | Description |',
    '| --- | --- |',
    ...commands.map(([command, args, description, { aliases, access } = {}]) => {
      const aliasText = aliases ? ` Also available as ${aliases.map((alias) => code(`hub ${alias}`)).join(', ')}.` : '';
      const accessText = access ? ` **${access}.**` : '';
      return `| ${code(usage(command, args))} | ${description}${aliasText}${accessText} |`;
    }),
  ].join('\n'));
  return [
    '# Hub command reference',
    '<!-- Generated from src/commands.js by node scripts/generate-command-reference.js. -->',
    'Run `hub help` for the same command list in your terminal. Square brackets indicate optional arguments. Aliases accept the same arguments as the listed command.',
    'Use `--project <name>` to select a project, `--agent <name>` or `HUB_AGENT` to identify an agent, and `--json` for supported machine-readable output. Use `--no-github` to skip GitHub syncing for a command.',
    ...groups,
    'See [settings.md](settings.md) for local settings and the [README](../README.md#everyday-use) for workflow examples.',
  ].join('\n\n') + '\n';
}
