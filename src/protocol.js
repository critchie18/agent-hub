import fs from 'node:fs';
import path from 'node:path';

export const KNOWN_AGENTS = ['claude', 'antigravity', 'codex', 'grok', 'muse'];
const START = '<!-- agent-hub:start -->';
const END = '<!-- agent-hub:end -->';

/** The rules every agent follows. `agent` = its hub name, or null for the generic version. */
export function protocolText(agent = null) {
  const name = agent || '<your-name>';
  const who = agent
    ? `Your agent name is \`${agent}\`. Put \`--agent ${agent}\` on every hub command.`
    : 'Your agent name is the tool you are: `claude` (Claude Code), `antigravity` (Google Antigravity CLI), ' +
      '`codex` (OpenAI Codex CLI), `grok` (Grok Build) or `muse` (Meta Muse Code). Any other tool: its own short lowercase name. ' +
      'Put `--agent <your-name>` on every hub command.';
  return `## Shared hub (Agent Hub)

Several AI tools take turns on this work, because each one has usage limits. They share one database through the \`hub\` command, so any of them can pick up where another stopped. ${who}

### When you start
1. If this folder is a git repository, pull the latest changes first.
2. Run \`hub start --agent ${name}\`. It shows what the last agent did and what it said to do next, and it gives you a task (yours from before, if you had one).
3. Read the last handoff before changing anything. If \`hub start\` says another agent claimed a task here in the last few hours, ask the user before touching the same files.

### While you work
- Work on the task you were given. Add new work for later with \`hub add "title" --details "..."\`.
- Before researching something, search what's already known: \`hub search "words"\`.
- Save findings for the other agents: \`hub note "title" --body "..." --tags tag1,tag2 --source <url>\`.
- In a git repository, commit and push in small steps with clear messages, so nothing is lost if you're cut off. Do the git steps yourself; don't ask the user to run git commands.

### Before you stop (when finished, or as soon as you're near a usage limit: early, not late)
- Commit and push first if this is a git repository.
- Finished: \`hub done <task-id> --agent ${name} --summary "what you did"\`
- Not finished: \`hub handoff --agent ${name} --summary "what you did" --next "the exact next step"\`. This hands your task back so the next agent continues it first.

### Typing text into hub commands
- Wrap text in double quotes: \`--summary "Fixed the login bug"\`.
- In **PowerShell** (Windows), a \`$\` inside double quotes is replaced, so "$20/month" would be saved as "/month". Use single quotes for text containing \`$\` or backticks: \`--body 'Costs $20/month'\`. To put a single quote inside single quotes in PowerShell, double it: \`'it''s'\`.

### Other commands
\`hub status\` (overview), \`hub tasks\`, \`hub show <id>\`, \`hub last\` (recent handoffs), \`hub notes\`, \`hub agents\` (who is out of usage), \`hub help\`.`;
}

/** Wraps the protocol in markers so it can be updated later without touching the rest of the file. */
export function protocolBlock(agent) {
  return `${START}\n${protocolText(agent)}\n${END}\n`;
}

/** Adds or refreshes the hub section in one instruction file. Returns 'created' | 'updated' | 'added'. */
export function writeInstructionFile(file, agent, block = protocolBlock(agent)) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, block);
    return 'created';
  }
  const current = fs.readFileSync(file, 'utf8');
  const s = current.indexOf(START);
  const e = current.indexOf(END);
  if (s !== -1 && e > s) {
    const after = current.slice(e + END.length).replace(/^\r?\n/, '');
    const next = current.slice(0, s) + block + after;
    if (next === current) return 'unchanged';
    fs.writeFileSync(file, next);
    return 'updated';
  }
  fs.writeFileSync(file, current.replace(/\s*$/, '') + '\n\n' + block);
  return 'added';
}

/**
 * The instruction files each tool reads in a project folder.
 * CLAUDE.md is Claude Code's. AGENTS.md is the shared convention read by
 * OpenAI Codex CLI, Google Antigravity CLI (which prefers it over the legacy GEMINI.md) and many other agents.
 */
export const INSTRUCTION_FILES = [
  { file: 'AGENTS.md', agent: null },
  { file: 'CLAUDE.md', agent: 'claude' },
];

export function setupProject(dir) {
  return INSTRUCTION_FILES.map(({ file, agent }) => ({
    file,
    result: writeInstructionFile(path.join(dir, file), agent),
  }));
}
