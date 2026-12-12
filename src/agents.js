import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { PROCESS_RULE, writeInstructionFile } from './protocol.js';
import { runCmd } from './doctor.js';
import { readConfig } from './config.js';
import { resolveRunner, vendorInvocation } from './native-runner.js';
import { apiKeyVarsSet } from './signin-guard.js';
import { SERVER_NAME } from './mcp.js';
import { ROOT } from './version.js';
import { setupClaudeDesktop, writeSkillZip } from './desktop.js';

/**
 * The always-on rules for every AI tool, in every folder (global instruction files).
 * The same text goes to every tool, because some tools read other tools' files
 * (for example, Muse Code reads Codex's and Claude's), so it can't name just one agent.
 */
export function globalProtocolText() {
  return `## Shared hub (Agent Hub): applies in every folder

You are one of several AI tools that share notes and hand work to each other through the \`hub\` command, so the user can switch tools when one runs out of usage. Your agent name is the tool you are: \`claude\` (Claude Code), \`codex\` (OpenAI Codex), \`antigravity\` (Google Antigravity), \`grok\` (Grok Build, or Grok in Cursor) or \`muse\` (Meta Muse Code). Put \`--agent <your-name>\` on hub commands that need it.

${PROCESS_RULE}

- **Hub tools:** if you have the \`agent-hub\` MCP tools (\`hub_start\`, \`hub_handoff\`, \`hub_search\`, \`hub_note\`, \`hub_task_phase\`...), use them instead of typing \`hub\` commands, and pass \`folder\` (the full path you're working in) on each call. The \`agent-hub\` skill explains the routine.
- **Shared memory:** before researching or deciding something, run \`hub search "a few words"\` (and \`hub memory\` in a project) and reuse what other agents found. Record what they must know, with a type: \`hub note "title" --type decision --body "what and why"\` (types: decision, fact, howto, gotcha, runbook, reference, finding, question, note; say how sure you are with \`--confidence confirmed|proposed\` and \`--evidence \"...\"\`; add \`--global\` if it applies to every project, \`--source <url>\` for research). Correct an entry with \`hub note edit <id>\` rather than adding a duplicate.
- **The other AIs:** the knowledge base has an entry for each AI tool (how it's installed and signed in, how to get a review from it, its plan and usage limits): \`hub search "AI agent"\`, and \`hub agents\` shows which are available.
- **Tasks:** work is tracked as tasks with IDs like AH-0042 that move through phases (planning, spec, design, dev, review, runbook, deploy, done); your role follows the phase, and a different AI reviews each phase's work (\`hub task review\`). See \`hub task board\` and \`hub help\`.
- **Sending a job to another AI:** when the user says "ask muse to ..." (or codex, antigravity, grok, claude), use \`hub_ask\` (or \`hub ask <ai> "job"\`). It becomes a task for that AI and, when that AI is on this computer, it starts right away in the background.
- **Picking up work:** if the user says "continue", "pick up where we left off" or similar, run \`hub start --agent <your-name>\` and follow the last handoff. If the user says another AI ran out of usage, first mark it out (\`hub out <its-name>\`), so its unfinished task comes to you.
- **Projects with their own system:** if a folder's own instructions (its CLAUDE.md, AGENTS.md or similar) name its own knowledge base, task tracker or handoff process, use that for the project's facts, tasks and handoffs, and follow its rules where they differ from these. Use the hub there only for what that system doesn't cover, such as usage limits.
- **Projects using the hub:** if the folder's AGENTS.md or CLAUDE.md has a "Shared hub" section, follow it fully (claiming tasks, handoffs).
- **Branches, commits and PRs:** work on a feature branch (don't push directly to \`main\`/\`master\`), put the task ID in the commit subject (e.g. \`AH-0042: add reset link\`), end the message with a line \`Agent: <your-name>@<computer name>\` (the computer name is what \`hostname\` prints), and open a pull request (\`hub task link <id> pr <url>\`) so CI runs. Only the user merges.
- **Stopping mid-task or near a usage limit:** save your work (commit and push if it's a git repository), then record \`hub handoff --agent <your-name> --summary "what you did" --next "the exact next step"\` so another AI can continue.
- **PowerShell:** a \`$\` inside double quotes is replaced, so use single quotes for text containing \`$\`.
- \`hub help\` lists all commands. If \`hub\` isn't installed or can't connect, carry on normally.`;
}

/**
 * Turns on network access in Codex's workspace-write sandbox (so commands like hub can
 * reach the internet), keeping everything else in config.toml as it is.
 * Returns { text, result } where result is 'added' | 'updated' | 'unchanged' | 'manual'.
 */
export function enableCodexNetwork(toml) {
  const text = String(toml ?? '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.split(/\r?\n/) : [];

  // Inline table form: sandbox_workspace_write = { ... } -> too risky to edit automatically.
  if (lines.some((l) => /^\s*sandbox_workspace_write\s*=\s*\{/.test(l))) return { text, result: 'manual' };

  // Dotted key at the top level (before any [section]).
  const firstSection = lines.findIndex((l) => /^\s*\[/.test(l));
  const topEnd = firstSection === -1 ? lines.length : firstSection;
  for (let i = 0; i < topEnd; i++) {
    const m = lines[i].match(/^(\s*sandbox_workspace_write\.network_access\s*=\s*)(\S+)(.*)$/);
    if (m) {
      if (m[2] === 'true') return { text, result: 'unchanged' };
      lines[i] = `${m[1]}true${m[3]}`;
      return { text: lines.join(eol), result: 'updated' };
    }
  }

  // [sandbox_workspace_write] table.
  const header = lines.findIndex((l) => /^\s*\[\s*sandbox_workspace_write\s*\]\s*(#.*)?$/.test(l));
  if (header !== -1) {
    let end = lines.length;
    for (let i = header + 1; i < lines.length; i++) {
      if (/^\s*\[/.test(lines[i])) { end = i; break; }
    }
    for (let i = header + 1; i < end; i++) {
      const m = lines[i].match(/^(\s*network_access\s*=\s*)(\S+)(.*)$/);
      if (m) {
        if (m[2] === 'true') return { text, result: 'unchanged' };
        lines[i] = `${m[1]}true${m[3]}`;
        return { text: lines.join(eol), result: 'updated' };
      }
    }
    lines.splice(header + 1, 0, 'network_access = true');
    return { text: lines.join(eol), result: 'updated' };
  }

  const base = text.length && !/\r?\n$/.test(text) ? text + eol : text;
  const sep = base.length ? eol : '';
  return {
    text: `${base}${sep}# Added by Agent Hub: lets commands such as hub reach the internet${eol}[sandbox_workspace_write]${eol}network_access = true${eol}`,
    result: 'added',
  };
}

/** The Codex models hub keeps you on: gpt-<version>-sol or gpt-<version>-astra. */
const CODEX_PREFERRED = /^gpt-(\d+(?:\.\d+)*)-(sol|astra)$/;

function parseCodexModel(slug) {
  const m = CODEX_PREFERRED.exec(String(slug ?? ''));
  return m ? { slug: m[0], version: m[1].split('.').map(Number), family: m[2] } : null;
}

/** Newer version wins (6 < 6.1 < 6.2); at the same version Sol wins over Astra. */
function compareCodexModels(a, b) {
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const d = (a.version[i] ?? 0) - (b.version[i] ?? 0);
    if (d) return d;
  }
  return (a.family === 'sol') - (b.family === 'sol');
}

/** Codex's own lists of the models it can use (it refreshes them itself): the text of each models_cache*.json. */
export function readCodexModelCaches(codexHome) {
  let names = [];
  try { names = fs.readdirSync(codexHome).filter((n) => /^models_cache.*\.json$/i.test(n)); } catch { return []; }
  return names.map((n) => { try { return fs.readFileSync(path.join(codexHome, n), 'utf8'); } catch { return ''; } });
}

/** The newest Sol or Astra model in Codex's model lists (hidden ones left out), or null if there's none. */
export function newestCodexModel(cacheTexts) {
  let best = null;
  for (const text of cacheTexts || []) {
    let data;
    try { data = JSON.parse(text); } catch { continue; }
    for (const m of Array.isArray(data?.models) ? data.models : []) {
      if (!m || m.visibility === 'hide') continue;
      const p = parseCodexModel(m.slug);
      if (p && (!best || compareCodexModels(p, best) > 0)) best = p;
    }
  }
  return best ? best.slug : null;
}

/**
 * Sets the top-level `model =` in Codex's config.toml to `slug`, keeping everything else
 * (profiles, comments, line endings). It only moves up: an older Sol/Astra model is replaced,
 * a newer one is left, and a model of another kind (your own choice) is kept.
 * Returns { text, result, from }: 'added' | 'updated' | 'unchanged' | 'kept'.
 */
export function setCodexModel(toml, slug) {
  const text = String(toml ?? '');
  const want = parseCodexModel(slug);
  if (!want) return { text, result: 'unchanged', from: null };
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.split(/\r?\n/) : [];
  const firstSection = lines.findIndex((l) => /^\s*\[/.test(l));
  const topEnd = firstSection === -1 ? lines.length : firstSection;
  for (let i = 0; i < topEnd; i++) {
    const m = lines[i].match(/^(\s*model\s*=\s*)(["'])([^"']*)\2(.*)$/);
    if (!m) continue;
    const have = parseCodexModel(m[3]);
    if (m[3] === want.slug) return { text, result: 'unchanged', from: m[3] };
    if (!have) return { text, result: 'kept', from: m[3] };
    if (compareCodexModels(have, want) >= 0) return { text, result: 'unchanged', from: m[3] };
    lines[i] = `${m[1]}${m[2]}${want.slug}${m[2]}${m[4]}`;
    return { text: lines.join(eol), result: 'updated', from: m[3] };
  }
  return { text: `model = "${want.slug}"${eol}${text}`, result: 'added', from: null };
}

/** The Claude Code hooks hub installs: project memory at the start of a session, and a reminder before stopping with a task still claimed. */
export const CLAUDE_HOOKS = {
  SessionStart: { hooks: [{ type: 'command', command: 'hub hook session-start', timeout: 20 }] },
  Stop: { hooks: [{ type: 'command', command: 'hub hook stop', timeout: 20 }] },
  // Claude ran out of usage mid-turn: record the handoff and mark Claude out, so the next AI just continues.
  StopFailure: { matcher: 'rate_limit', hooks: [{ type: 'command', command: 'hub hook stop-failure', timeout: 20 }] },
};
/** Claude Code's status line: shows usage, and lets the hub warn Claude before it runs out. */
export const CLAUDE_STATUS_LINE = { type: 'command', command: 'hub statusline' };
const isHubHook = (h) => typeof h?.command === 'string' && /^hub hook /.test(h.command.trim());

/**
 * Adds (or updates) hub's hooks in Claude Code's settings.json text, keeping everything else.
 * Returns { text, result }: 'added' | 'updated' | 'unchanged' | 'manual' (the file isn't valid JSON).
 */
export function installClaudeHooks(jsonText) {
  const text = String(jsonText ?? '');
  let settings;
  try {
    settings = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { text, result: 'manual' };
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return { text, result: 'manual' };
  const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks) ? settings.hooks : {};
  let changed = false;
  let had = false;
  for (const [event, group] of Object.entries(CLAUDE_HOOKS)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : [];
    const idx = groups.findIndex((g) => Array.isArray(g?.hooks) && g.hooks.some(isHubHook));
    if (idx === -1) {
      groups.push(structuredClone(group));
      changed = true;
    } else {
      had = true;
      const g = groups[idx];
      const others = g.hooks.filter((h) => !isHubHook(h));
      const want = { ...g, hooks: [...others, ...structuredClone(group.hooks)] };
      if (JSON.stringify(want) !== JSON.stringify(g)) {
        groups[idx] = want;
        changed = true;
      }
    }
    hooks[event] = groups;
  }
  // The status line, only if there isn't one already (yours is never replaced).
  if (!settings.statusLine) {
    settings.statusLine = { ...CLAUDE_STATUS_LINE };
    changed = true;
  } else if (/^hub statusline/.test(String(settings.statusLine.command || '').trim()) && JSON.stringify(settings.statusLine) !== JSON.stringify(CLAUDE_STATUS_LINE)) {
    settings.statusLine = { ...CLAUDE_STATUS_LINE };
    changed = true;
    had = true;
  }
  if (!changed) return { text, result: 'unchanged' };
  settings.hooks = hooks;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return { text: JSON.stringify(settings, null, 2).replace(/\n/g, eol) + eol, result: had ? 'updated' : 'added' };
}

/** The agent-hub skill: the routine, loaded by an AI when it's relevant. */
export function skillText() {
  return `---
name: agent-hub
description: Agent Hub, the shared tasks, handoffs and knowledge base for the user's AI tools (Claude Code, Codex, Antigravity, Grok Build, Muse Code). Use when starting or continuing work in a project ("continue", "pick up where we left off"), before stopping mid-task or near a usage limit, when recording or looking up a decision, fact, gotcha or finding, when moving a task through its phases (planning, spec, design, dev, review, runbook, deploy), or when reviewing another AI's work.
---

# Agent Hub

Several AI tools take turns on the same work, so the user can switch when one runs out of usage. The hub is their shared database: tasks with IDs like AH-0042, handoffs, and a knowledge base. Your agent name is the tool you are: claude, codex, antigravity, grok or muse.

Use the \`agent-hub\` MCP tools if you have them (pass \`folder\`, the full path of the folder you're working in, on every call); otherwise run the \`hub\` command with \`--agent <your-name>\`. If a project's own instructions name its own knowledge base or task tracker, use that instead.

${PROCESS_RULE}

## Starting
If the user says another AI ran out of usage, mark it out first (\`hub_out\` can only mark yourself, so run \`hub out <its-name>\`, or tell the user to): its unfinished task then comes to you.
1. In a git repository, pull first.
2. \`hub_start\` (or \`hub start --agent <name>\`): it shows the last handoff, the project's memory (decisions in force, gotchas, open findings and questions: follow them) and gives you a task with its phase and your role.
3. If it gives you a review, check the work and give a verdict; don't redo it. If it gives you back your own work with review notes, make those changes first.

## While working
- Search before researching or deciding: \`hub_search\`. Record what others must know with \`hub_note\` (type decision, fact, gotcha, howto, runbook, reference, finding or question; say how sure you are with confidence, and what showed it with evidence). Correct an entry with \`hub_note_edit\` instead of duplicating it.
- Add progress to the task's history: \`hub_task_note\`. Attach links (spec, pr, runbook): \`hub_task_link\`.
- Work on a task branch (don't push directly to \`main\`/\`master\`). Commit and push in small steps with the task ID in the subject and a trailing line \`Agent: <your-name>@<computer name>\`, then open a pull request and link it with \`hub_task_link\`.

## Sending a job to another AI
When the user says "ask muse to create a web page" (or codex, antigravity, grok, claude, grok-bot, chatgpt), call \`hub_ask\` with that AI, the job and \`folder\`. If that AI is installed on this computer it starts right away in the background; tell the user the task ID so they can follow it (\`hub_task_show\`). Otherwise it gets the job first the next time it starts.

## The other AIs
The knowledge base has an entry for each AI tool: how it's installed and signed in, where it reads the hub, how to get a review from it, and the user's plan for it. \`hub_search\` "AI agent" finds them; \`hub_agents\` shows which are available or out of usage, with their plans.

## Phases and reviews
- When your phase's work is done: \`hub_task_phase\` to the task's next step (its workflow: \`hub_task_workflow\`), with a note. To leave a step out, say why with \`hub_task_skip\`. Tasks can go back.
- Every phase's work (triage, planning, spec, design, dev, runbook, deploy) is reviewed by a different AI: \`hub_task_review\` with pass, changes (pass once these changes are made) or fail (redo, then review again). You can't review your own work.
- Finished: \`hub_done\` with a summary. After a deploy that you checked is working: \`hub_deployed\`.
- Automated loop (opt-in per project with \`hub loop on\`; off by default): when on, after each change the hub starts the next AI on the next step (a review, rework, the next phase). \`hub_run\` starts it now and says why tasks are waiting.
- Business questions are for the user: product scope and priorities, money and plans, accounts, anything other people see or use (deploys wait for the user's OK via \`hub task approve <id> deploy\`), legal and privacy. Record each with \`hub_note\` (type question, linked to the task) and carry on; never wait for an answer. Everything else you decide, and the reviewer checks it.

## Stopping (when done, or as soon as you're near a usage limit: early, not late)
1. Commit and push.
2. \`hub_handoff\` with a summary of what you did and the exact next step. Optionally \`hub_out\` with when you'll be back.
`;
}

/** Where the skill goes: Claude Code's folder (also read by Grok Build and Muse Code), Codex's, and Antigravity's. */
export function skillFiles({ home = os.homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return [
    { tool: 'Claude Code (also read by Grok Build and Muse Code)', file: path.join(claudeDir, 'skills', 'agent-hub', 'SKILL.md') },
    { tool: 'OpenAI Codex', file: path.join(codexHome, 'skills', 'agent-hub', 'SKILL.md') },
    { tool: 'Google Antigravity', file: path.join(home, '.gemini', 'skills', 'agent-hub', 'SKILL.md') },
  ];
}

/**
 * AH-0266: Codex starts MCP servers with only a few environment variables (HOME, PATH, USER, ...)
 * unless the entry lists more in env_vars. hub's MCP server needs these from an AI job: HUB_BROKER
 * (a job running as the AI account reaches the hub only through the broker), the job's identity, and
 * HUB_HOME for a hub kept outside ~/.agent-hub. Names only: Codex passes on their values.
 */
export const CODEX_MCP_ENV_VARS = Object.freeze(['HUB_BROKER', 'HUB_RUN_ID', 'HUB_AGENT', 'HUB_GITHUB', 'HUB_PROJECT', 'HUB_DEFAULT_PROJECT', 'HUB_NO_DISPATCH', 'HUB_HOME']);

/** How each AI tool's own command adds a user-wide MCP server. */
export const MCP_CLIENTS = [
  { tool: 'Claude Code', cmd: 'claude', agent: 'claude', defaults: { type: 'stdio', env: {} }, remove: ['mcp', 'remove', '--scope', 'user', SERVER_NAME], add: (c) => ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', ...c] },
  { tool: 'OpenAI Codex', cmd: 'codex', agent: 'codex', replaces: true, extra: { env_vars: [...CODEX_MCP_ENV_VARS] }, add: (c) => ['mcp', 'add', SERVER_NAME, '--', ...c] },
  { tool: 'Google Antigravity', cmd: 'agy', agent: 'antigravity', replaces: true, defaults: { disabled: false }, add: (c) => ['mcp', 'add', SERVER_NAME, '--', ...c] },
  { tool: 'Grok Build', cmd: 'grok', agent: 'grok', replaces: true, defaults: { enabled: true }, add: (c) => ['mcp', 'add', SERVER_NAME, '--', ...c] },
  { tool: 'Meta Muse Code', cmd: 'muse', agent: 'muse', remove: ['mcp', 'remove', SERVER_NAME, '--user'], add: (c) => ['mcp', 'add', SERVER_NAME, '--user', '--', ...c] },
];

/** The command that starts hub's MCP server for one agent: node and hub's script by full path, so no shell or PATH is needed. */
export function mcpCommand(agent, { node = stableNode(), script = path.join(ROOT, 'bin', 'hub.js'), desktop = false } = {}) {
  return [node, script, 'mcp', '--agent', agent, ...(desktop ? ['--desktop'] : [])];
}

/**
 * The Node.js to name in AI CLIs' settings. A server's Node.js lives in a versioned folder
 * (/opt/node-vX.Y.Z, install.sh --server) that an update replaces: when this one was started through
 * /usr/local/bin/node, name that link instead, so the settings keep working after the update.
 */
export function stableNode({ execPath = process.execPath, link = '/usr/local/bin/node', realpath = fs.realpathSync } = {}) {
  if (!execPath.startsWith('/opt/node-v')) return execPath;
  try {
    return realpath(link) === execPath ? link : execPath;
  } catch {
    return execPath;
  }
}

/** Where hub keeps the Claude Desktop skill zip. */
export const skillZipPath = ({ home = os.homedir(), env = process.env } = {}) =>
  path.join(env.HUB_HOME || env.AGENT_HUB_HOME || path.join(home, '.agent-hub'), 'agent-hub-skill.zip');

/** What currentMcpEntry returns when a config cannot be read or understood. */
export const MCP_UNKNOWN = 'unknown';

/** Reads the entire user-wide entry, including settings the MCP add command may not support. */
export function currentMcpEntry(cmd, { home = os.homedir(), env = process.env } = {}) {
  const files = {
    claude: path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
    codex: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
    agy: path.join(home, '.gemini', 'config', 'mcp_config.json'),
    grok: path.join(env.GROK_HOME || path.join(home, '.grok'), 'config.toml'),
    muse: path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'muse', 'settings.json'),
  };
  if (!Object.hasOwn(files, cmd) || (cmd === 'agy' && (env.GEMINI_CLI_HOME || env.ANTIGRAVITY_HOME))) return MCP_UNKNOWN;
  const file = files[cmd];
  const toml = path.extname(file) === '.toml';
  const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
    const config = toml ? parseToml(text) : JSON.parse(text);
    if (!isRecord(config)) return MCP_UNKNOWN;
    const entries = config[toml ? 'mcp_servers' : 'mcpServers'];
    if (entries === undefined) return null;
    if (!isRecord(entries)) return MCP_UNKNOWN;
    if (!Object.hasOwn(entries, SERVER_NAME)) return null;
    return isRecord(entries[SERVER_NAME]) ? entries[SERVER_NAME] : MCP_UNKNOWN;
  } catch (e) {
    return e.code === 'ENOENT' ? null : MCP_UNKNOWN;
  }
}

/** Adds hub's MCP server to installed tools, keeping any existing entry that cannot be safely updated. */
/** True when an MCP entry is one hub wrote for this AI: only its command and hub.js path differ from what hub wants. */
export function hubShaped(existing, want, agent) {
  if (typeof existing.command !== 'string' || !Array.isArray(existing.args) || existing.args.some((a) => typeof a !== 'string')) return false;
  if (!isDeepStrictEqual({ ...existing, command: want.command, args: want.args }, want)) return false;
  const [script, ...rest] = existing.args;
  return typeof script === 'string' && /(^|[\\/])hub\.js$/.test(script)
    && (isDeepStrictEqual(rest, ['mcp', '--agent', agent]) || isDeepStrictEqual(rest, ['mcp', '--agent', agent, '--desktop']));
}

/** Remove-then-add for a hub-written entry, with one retry, putting the old entry back if both adds fail. */
async function replaceHubEntry(c, run, current, oldCmd, newCmd, have) {
  const removed = (await run(c.cmd, c.remove, { timeout: 60000 })).code === 0;
  if (!removed) {
    if (isDeepStrictEqual(current(c.cmd), have)) return `skipped: couldn't remove the old "${SERVER_NAME}" entry to update it, so it was left as it is`;
    return `failed: removing the old "${SERVER_NAME}" entry didn't work and the entry changed; check the tool's MCP settings, then run hub setup-agents again`;
  }
  let r = await run(c.cmd, c.add(newCmd), { timeout: 60000 });
  if (r.code !== 0) r = await run(c.cmd, c.add(newCmd), { timeout: 60000 });
  if (r.code === 0) return 'updated';
  const why = 'the vendor rejected MCP registration';
  const back = await run(c.cmd, c.add(oldCmd), { timeout: 60000 });
  return back.code === 0 && isDeepStrictEqual(current(c.cmd), have)
    ? `failed: ${why}; the entry it had before was put back as it was`
    : `failed, and it's no longer added: ${why} (putting back the old entry didn't work either; run hub setup-agents again)`;
}

export async function registerMcp({
  run = runCmd, has, node, script, home, env = process.env, config = readConfig(),
  current = (cmd) => currentMcpEntry(cmd, { home, env }),
} = {}) {
  const results = [];
  for (const c of MCP_CLIENTS) {
    const what = `${c.tool}: hub tools (MCP server "${SERVER_NAME}")`;
    // Installer CI configures local MCP entries without signing in or invoking a model.
    const blocked = apiKeyVarsSet(c.agent, env).length ? 'API key environment variable set' : null;
    const verified = run !== runCmd && has
      ? (has(c.cmd) ? { ok: true, executable: c.cmd, prefixArgs: [] } : { ok: false, reason: 'not installed' })
      : resolveRunner(c.agent, { env, config, home });
    if (blocked || !verified.ok) {
      const reason = blocked || verified.reason;
      results.push({ what, file: '', result: reason === 'not installed' ? reason : 'skipped: ' + reason });
      continue;
    }
    const invoke = (_cmd, args, options) => {
      const call = vendorInvocation(c.agent, verified, args, env);
      return run(call.executable, call.args, { ...options, ...call.options, verified: true });
    };
    const file = `${c.cmd} mcp`;
    const [command, ...args] = mcpCommand(c.agent, { node, script });
    const defaults = { args: [], ...c.defaults };
    const want = { ...defaults, command, args, ...c.extra }; // extra: settings hub adds itself after the add (finishCodexMcp)
    const have = current(c.cmd);
    if (have === MCP_UNKNOWN) {
      results.push({ what, file, result: `skipped: couldn't read its current "${SERVER_NAME}" entry; check the tool's MCP settings before running hub setup-agents again` });
      continue;
    }
    let replaceOld = null;
    if (have !== null) {
      const existing = { ...defaults, ...have };
      // Settings in extra are hub's own, set after the add (finishCodexMcp), so they don't call for one.
      if (isDeepStrictEqual({ ...existing, ...c.extra }, want)) {
        results.push({ what, file, result: 'unchanged' });
        continue;
      }
      // Tools that can't replace in one step (Claude Code, Muse) may only remove and re-add an
      // entry hub itself wrote: nothing but the command and arguments differ, and the arguments
      // still point at a hub.js for this AI. A Node upgrade changes the node path, for example.
      if (!c.replaces && c.remove && hubShaped(existing, want, c.agent)) replaceOld = [existing.command, ...existing.args];
      else if (!c.replaces || typeof existing.command !== 'string' ||
          !Array.isArray(existing.args) || existing.args.some((arg) => typeof arg !== 'string') ||
          !isDeepStrictEqual({ ...existing, command, args, ...c.extra }, want)) {
        results.push({ what, file, result: `skipped: existing "${SERVER_NAME}" entry can't be safely replaced; update its command and arguments in the tool's MCP settings if needed` });
        continue;
      }
    }

    if (replaceOld) {
      results.push({ what, file, result: await replaceHubEntry(c, invoke, current, replaceOld, [command, ...args], have) });
      continue;
    }

    // Never remove an entry first. Retrying makes sense only while the full snapshot still matches.
    const add = c.add([command, ...args]);
    let r = await invoke(c.cmd, add, { timeout: 60000 });
    if (r.code !== 0 && isDeepStrictEqual(current(c.cmd), have)) r = await invoke(c.cmd, add, { timeout: 60000 });
    if (r.code === 0) {
      results.push({ what, file, result: 'added' });
      continue;
    }
    const why = 'the vendor rejected MCP registration';
    results.push({ what, file, result: `failed: ${why}` });
  }
  return results;
}

/**
 * Sets env_vars on Codex's [mcp_servers.agent-hub] table (see CODEX_MCP_ENV_VARS), leaving the rest
 * of the file as it is. Returns { text, result }: unchanged, added, updated, or not-found (no entry).
 */
export function setCodexMcpEnvVars(text, names = CODEX_MCP_ENV_VARS) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((l) => /^\s*\[\s*mcp_servers\s*\.\s*(?:agent-hub|"agent-hub"|'agent-hub')\s*\]\s*(?:#.*)?$/.test(l));
  if (header === -1) return { text, result: 'not-found' };
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) if (/^\s*\[/.test(lines[i])) { end = i; break; }
  const line = `env_vars = [${names.map((n) => JSON.stringify(n)).join(', ')}]`;
  for (let i = header + 1; i < end; i++) {
    if (/^\s*env_vars\s*=/.test(lines[i])) {
      if (lines[i].trim() === line) return { text, result: 'unchanged' };
      // Only a one-line list is replaced; anything else is left for the person to change.
      if (!/^\s*env_vars\s*=\s*\[[^\]]*\]\s*(?:#.*)?$/.test(lines[i])) return { text, result: 'not-found' };
      lines[i] = line;
      return { text: lines.join(eol), result: 'updated' };
    }
  }
  lines.splice(header + 1, 0, line);
  return { text: lines.join(eol), result: 'added' };
}

/** After registerMcp: Codex's hub entry passes on the variables hub's MCP server needs in a job. */
export function finishCodexMcp({ home = os.homedir(), env = process.env } = {}) {
  const file = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  const what = 'OpenAI Codex: hub tools get the AI job\'s hub settings (env_vars)';
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { what, file, result: 'not installed' };
  }
  const set = setCodexMcpEnvVars(text);
  if (set.result === 'not-found') return { what, file, result: `skipped: no "${SERVER_NAME}" entry with a one-line env_vars list to update` };
  if (set.text !== text) fs.writeFileSync(file, set.text);
  return { what, file, result: set.result };
}

/** Where each tool reads its global (every-folder) instructions. */
export function globalInstructionFiles({ home = os.homedir(), env = process.env } = {}) {
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  return [
    { tool: 'Claude Code', file: path.join(claudeDir, 'CLAUDE.md') },
    { tool: 'OpenAI Codex (also read by Muse Code)', file: path.join(codexHome, 'AGENTS.md') },
    { tool: 'Google Antigravity', file: path.join(home, '.gemini', 'AGENTS.md') },
    { tool: 'Grok Build', file: path.join(home, '.grok', 'AGENTS.md') },
  ];
}

/**
 * Sets up every AI tool on this computer: global hub rules for each tool, and
 * optional network access for Codex's sandbox via HUB_CODEX_NETWORK=1.
 * Safe to run again (it only updates its own sections).
 */
export function setupAgents({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const results = [];
  const block = `<!-- agent-hub:start -->\n${globalProtocolText()}\n<!-- agent-hub:end -->\n`;
  for (const { tool, file } of globalInstructionFiles({ home, env })) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    results.push({ what: `${tool}: hub rules`, file, result: writeInstructionFile(file, null, block) });
  }
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const codexConfig = path.join(codexHome, 'config.toml');
  const current = fs.existsSync(codexConfig) ? fs.readFileSync(codexConfig, 'utf8') : '';
  let codexText = current;
  const network = enableCodexNetwork(current);
  const what = 'OpenAI Codex: internet access for commands (hub)';
  if (env.HUB_CODEX_NETWORK === '1') {
    codexText = network.text;
    results.push({ what, file: codexConfig, result: network.result });
  } else {
    const result = network.result === 'unchanged' ? 'unchanged'
      : 'opt-in; set HUB_CODEX_NETWORK=1 in your environment and rerun hub setup-agents to enable network access for GitHub and deploy commands';
    results.push({ what, file: codexConfig, result });
  }
  // Codex's newest Sol/Astra model, from Codex's own model list (none yet until Codex has run once).
  const newest = newestCodexModel(readCodexModelCaches(codexHome));
  if (newest) {
    const set = setCodexModel(codexText, newest);
    codexText = set.text;
    const label = set.result === 'updated' ? `updated (was ${set.from})` : set.result === 'kept' ? `kept your choice, ${set.from}` : set.result;
    results.push({ what: `OpenAI Codex: model ${set.result === 'kept' ? set.from : newest} (newest Sol/Astra)`, file: codexConfig, result: label });
  }
  if (codexText !== current) fs.writeFileSync(codexConfig, codexText);
  const claudeSettings = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
  const before = fs.existsSync(claudeSettings) ? fs.readFileSync(claudeSettings, 'utf8') : '';
  const hooked = installClaudeHooks(before);
  if (hooked.result === 'added' || hooked.result === 'updated') {
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, hooked.text);
  }
  results.push({ what: 'Claude Code: hooks (project memory at start, reminder before stopping)', file: claudeSettings, result: hooked.result });
  const skill = skillText();
  for (const { tool, file } of skillFiles({ home, env })) {
    const had = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (had === skill) {
      results.push({ what: `${tool}: agent-hub skill`, file, result: 'unchanged' });
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, skill);
    results.push({ what: `${tool}: agent-hub skill`, file, result: had === null ? 'created' : 'updated' });
  }
  // Claude Desktop (Windows/Mac app): its own MCP settings, and the skill as a zip to upload once.
  const desktop = setupClaudeDesktop({ command: mcpCommand('claude', { desktop: true }), home, env, platform });
  if (desktop.length) {
    results.push(...desktop);
    const zip = skillZipPath({ home, env });
    results.push({ what: 'Claude Desktop: agent-hub skill (upload once: Customize > Skills)', file: zip, result: writeSkillZip(zip, skill), upload: true });
  }
  return results;
}
