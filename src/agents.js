import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeInstructionFile } from './protocol.js';

/**
 * The always-on rules for every AI tool, in every folder (global instruction files).
 * The same text goes to every tool, because some tools read other tools' files
 * (for example, Muse Code reads Codex's and Claude's), so it can't name just one agent.
 */
export function globalProtocolText() {
  return `## Shared hub (Agent Hub): applies in every folder

You are one of several AI tools that share notes and hand work to each other through the \`hub\` command, so the user can switch tools when one runs out of usage. Your agent name is the tool you are: \`claude\` (Claude Code), \`codex\` (OpenAI Codex), \`antigravity\` (Google Antigravity), \`grok\` (Grok Build) or \`muse\` (Meta Muse Code). Put \`--agent <your-name>\` on hub commands that need it.

- **Shared memory:** before researching or deciding something, run \`hub search "a few words"\` (and \`hub memory\` in a project) and reuse what other agents found. Record what they must know, with a type: \`hub note "title" --type decision --body "what and why"\` (types: decision, fact, howto, gotcha, runbook, reference, finding, question, note; say how sure you are with \`--confidence confirmed|proposed\` and \`--evidence \"...\"\`; add \`--global\` if it applies to every project, \`--source <url>\` for research). Correct an entry with \`hub note edit <id>\` rather than adding a duplicate.
- **Tasks:** work is tracked as tasks with IDs like AH-0042 that move through phases (planning, spec, design, dev, review, runbook, deploy, done); your role follows the phase, and a different AI reviews each phase's work (\`hub task review\`). See \`hub task board\` and \`hub help\`.
- **Picking up work:** if the user says "continue", "pick up where we left off" or similar, run \`hub start --agent <your-name>\` and follow the last handoff.
- **Projects using the hub:** if the folder's AGENTS.md or CLAUDE.md has a "Shared hub" section, follow it fully (claiming tasks, handoffs).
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
 * Sets up every AI tool on this computer: global hub rules for each tool, and network
 * access for Codex's sandbox. Safe to run again (it only updates its own sections).
 */
export function setupAgents({ home = os.homedir(), env = process.env } = {}) {
  const results = [];
  const block = `<!-- agent-hub:start -->\n${globalProtocolText()}\n<!-- agent-hub:end -->\n`;
  for (const { tool, file } of globalInstructionFiles({ home, env })) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    results.push({ what: `${tool}: hub rules`, file, result: writeInstructionFile(file, null, block) });
  }
  const codexConfig = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
  const current = fs.existsSync(codexConfig) ? fs.readFileSync(codexConfig, 'utf8') : '';
  const { text, result } = enableCodexNetwork(current);
  if (result === 'added' || result === 'updated') fs.writeFileSync(codexConfig, text);
  results.push({ what: 'OpenAI Codex: internet access for commands (hub)', file: codexConfig, result });
  return results;
}
