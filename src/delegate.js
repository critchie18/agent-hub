import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { which, launch } from './doctor.js';
import { hubDir } from './config.js';

/**
 * Sending a job to another AI ("ask muse to create a web page"): the job becomes a hub task for
 * that AI, and if that AI is installed on this computer it starts on it right away, in the
 * background, in the project's folder. Each runs in its own "no questions" mode, limited as below,
 * and records its progress in the hub (hub done / hub handoff) like any other session.
 */

/** How each AI runs one job without a window. Flags checked against each tool's own --help. */
export const RUNNERS = {
  claude: { cmd: 'claude', args: ({ prompt }) => ['-p', prompt, '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(hub:*)', 'Bash(git:*)', 'mcp__agent-hub__*'] },
  codex: { cmd: 'codex', args: ({ prompt, dir }) => ['exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', '-C', dir, prompt] },
  antigravity: { cmd: 'agy', args: ({ prompt }) => ['-p', prompt, '--mode', 'auto'] },
  grok: { cmd: 'grok', args: ({ file }) => ['--prompt-file', file, '--permission-mode', 'auto'] },
  muse: { cmd: 'muse', args: ({ file }) => ['exec', '--prompt-file', file, '--disable-approval', '--user-input-auto-resolve', '--trust-workspace'] },
};

/** The instructions the other AI gets. */
export function jobPrompt({ agent, task, dir }) {
  return [
    `You are ${agent}, working through Agent Hub (the shared task list for the user's AI tools). The user asked for this job to be done by you.`,
    `Your task is ${task.id}: ${task.title}.`,
    task.details ? `Details: ${task.details}` : '',
    `Work in this folder: ${dir}`,
    `1. Claim it: hub claim ${task.id} --agent ${agent}   (or the hub_claim tool).`,
    '2. Do the job. Check your work.',
    `3. If this folder is a git repository, commit (start the message with ${task.id}; end it with the line "Agent: ${agent}@<computer name>") and push.`,
    `4. Finish: hub done ${task.id} --agent ${agent} --summary "what you did and where"   (or hub_done).`,
    `If you can't finish: hub handoff --agent ${agent} --task ${task.id} --summary "what you did" --next "what's left"   (or hub_handoff).`,
  ].filter(Boolean).join('\n');
}

/** Can this AI run a job on this computer? */
export function canRun(agent, { has = (c) => Boolean(which(c)), env = process.env } = {}) {
  if (env.HUB_CLOUD === '1') return false; // the online hub has no AI tools to start
  const r = RUNNERS[agent];
  return Boolean(r && has(r.cmd));
}

/**
 * Starts the AI on the job in the background. Returns { pid, log, file }.
 * One line of instructions on the command line (Windows-safe), the full text in a file.
 */
export function startJob({ agent, task, dir, spawnFn = spawn, now = new Date() }) {
  const r = RUNNERS[agent];
  const runs = path.join(hubDir(), 'runs');
  fs.mkdirSync(runs, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const file = path.join(runs, `${task.id}-${agent}-${stamp}.md`);
  const log = path.join(runs, `${task.id}-${agent}-${stamp}.log`);
  const text = jobPrompt({ agent, task, dir });
  fs.writeFileSync(file, `${text}\n`);
  // A single line for the command line: cmd.exe treats % and newlines specially.
  const prompt = text.replace(/\s*\n\s*/g, ' ').replace(/%/g, ' percent');
  const exe = which(r.cmd) || r.cmd;
  const [f, a, extra] = launch(exe, r.args({ prompt, file, dir }));
  const out = fs.openSync(log, 'a');
  fs.writeSync(out, `# ${agent} working on ${task.id} in ${dir}, started ${now.toISOString()}\n`);
  const child = spawnFn(f, a, { cwd: dir, detached: true, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, HUB_AGENT: agent }, ...extra });
  child.on?.('error', (e) => {
    try {
      fs.appendFileSync(log, `\nCouldn't start ${r.cmd}: ${e.message}\n`);
    } catch {
      // nothing more to do
    }
  });
  child.unref?.();
  fs.closeSync(out);
  return { pid: child.pid, log, file, computer: os.hostname() };
}
