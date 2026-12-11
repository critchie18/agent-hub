import fs from 'node:fs';
import path from 'node:path';
import { RUNNER_ORDER, checkCliSignIn, grokModelProblem, runnerConfigBlock, signInBlock } from './signin-guard.js';
import { runCmd, which } from './doctor.js';
import { probeInvocation, resolveProbe } from './runas.js';
import { runAsSetting } from './jobs.js';
import { HubError } from './errors.js';
import { grokModelFor, hubDir, readConfig } from './config.js';

/**
 * AH-0266: `hub signin`, each AI's sign-in on this computer, using the same checks hub makes before
 * it starts a job (checkCliSignIn). With a user (--user, or jobs.runAs in doctor), each check runs as
 * that user through the job wrapper, the way jobs start (asJobUser), so it also proves the sudo rule
 * and the wrapper work. It never reads a credential file.
 */

/** Each AI's command, and how to sign in to it (shown to the person). */
export const SIGN_IN = {
  claude: { cmd: 'claude', name: 'Claude Code', login: 'claude auth login --claudeai' },
  codex: { cmd: 'codex', name: 'OpenAI Codex', login: 'codex login --device-auth' },
  antigravity: { cmd: 'agy', name: 'Google Antigravity', login: 'agy   (sign in when it asks, then leave it)' },
  grok: { cmd: 'grok', name: 'Grok Build', login: 'grok login --device-auth' },
  muse: { cmd: 'muse', name: 'Meta Muse Code', login: 'muse login' },
};

const ALIASES = { agy: 'antigravity', gemini: 'antigravity', 'claude-code': 'claude', openai: 'codex', meta: 'muse' };

/** The AIs named on the command line (all of them when none is), or an error naming the choices. */
export function signInAgents(names = []) {
  if (!names.length) return [...RUNNER_ORDER];
  return names.map((n) => {
    const raw = String(n).trim().toLowerCase();
    const agent = ALIASES[raw] || raw;
    if (!RUNNER_ORDER.includes(agent)) throw new HubError(`No AI called "${n}". Choose from ${RUNNER_ORDER.join(', ')}.`);
    return agent;
  });
}

/**
 * One row per AI: { agent, name, kind, signedIn, login, detail? }. kind is what checkCliSignIn
 * says (subscription, signed-out, api-key, unknown, skipped), or not-installed, or unreachable
 * (the wrapper or sudo refused, so nothing was checked).
 */
export async function signInStatus({ user = '', agents = RUNNER_ORDER, env = process.env, run = runCmd, platform = process.platform, has, config = readConfig(), verify = resolveProbe, unattendedVerdict = false } = {}) {
  if (user) {
    runAsSetting({ jobs: { runAs: user } }); // the same user-name rule as jobs.runAs
    if (platform !== 'linux') throw new HubError('hub signin --user works on Linux only (AI jobs run as another user only there).');
  }
  const simulated = run !== runCmd && has && verify === resolveProbe;
  const noSudo = user && !(has ? has('sudo') : which('sudo', env));
  return Promise.all(agents.map(async (agent) => {
    const info = SIGN_IN[agent];
    const row = { agent, name: info.name, login: info.login };
    const verdict = (reason) => unattendedVerdict ? { unattendedBlock: reason } : {};
    if (noSudo) return { ...row, kind: 'unreachable', signedIn: false, detail: 'sudo is not installed', ...verdict('sudo is not installed') };
    const descriptor = simulated
      ? ((user || has(info.cmd)) ? { ok: true, executable: info.cmd, prefixArgs: [], user } : { ok: false, reason: 'not installed' })
      : verify(agent, { env, config, user, platform });
    if (!descriptor.ok) {
      const reason = descriptor.reason;
      const kind = reason === 'not installed' ? 'not-installed'
        : /disabled in CI| is set/.test(reason) ? 'skipped' : 'unreachable';
      return { ...row, kind, signedIn: false, ...(kind === 'unreachable' ? { detail: reason } : {}), ...verdict(reason) };
    }
    const status = await checkCliSignIn(agent, (_cmd, args) => {
      const call = probeInvocation(agent, descriptor, args, { env, config, timeoutMs: 60000 });
      return run(call.executable, call.args, { ...call.options, verified: true, timeout: user ? 75000 : 60000 });
    }, { env });
    const configured = runnerConfigBlock(agent, { env, config, checkInstallRoots: !user });
    const model = agent === 'grok' && status.models ? grokModelProblem(grokModelFor(config), status.models) : null;
    return { ...row, kind: status.kind, signedIn: status.kind === 'subscription',
      ...verdict(configured || signInBlock(status) || model) };
  }));
}

const WORDS = {
  subscription: 'signed in (subscription)',
  'signed-out': 'not signed in',
  'api-key': 'signed in with an API key: sign out, then in with your subscription',
  unknown: "couldn't tell (the status check didn't show a subscription sign-in)",
  skipped: 'not checked here (an API key is set, or this is CI or the cloud)',
  'not-installed': 'not installed',
  unreachable: "couldn't run the check as that user",
};

/** What a row's status means, in words. */
export function signInDetail(r) {
  return `${WORDS[r.kind] || r.kind}${r.detail ? ` (${r.detail})` : ''}`;
}

export function formatSignInStatus(rows, user = '') {
  const lines = [`AI sign-ins${user ? ` as ${user} (through the job wrapper)` : ''}:`];
  for (const r of rows) {
    lines.push(`  ${r.agent.padEnd(12)} ${signInDetail(r)}`);
    if (!r.signedIn && r.kind !== 'not-installed' && r.kind !== 'unreachable' && r.kind !== 'skipped') {
      lines.push(`  ${''.padEnd(12)} sign in${user ? ` as ${user}` : ''}:  ${r.login}`);
    }
  }
  return lines.join('\n');
}

/**
 * The AI account install.sh --server set up (server.json: server true and aiUser), or "" when this
 * computer isn't set up that way. Shown by doctor before jobs.runAs is switched over.
 */
export function serverAiUser(file = path.join(hubDir(), 'server.json')) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return s?.server === true && typeof s.aiUser === 'string' ? runAsSetting({ jobs: { runAs: s.aiUser } }) : '';
  } catch {
    return '';
  }
}

/** doctor's Server group: each AI's sign-in as the AI account (rows from signInStatus with that user). */
export function serverSignInChecks(rows, user, { switched = true } = {}) {
  const G = 'Server';
  const checks = [];
  if (!switched) {
    checks.push({ group: G, status: 'info', label: 'AI jobs run as', detail: `not ${user} yet: install.sh --server switches them (jobs.runAs) once an AI and GitHub are signed in as ${user}`, fix: 'run the installer with --server again after signing in' });
  }
  for (const r of rows) {
    const label = `${r.name} as ${user}`;
    const detail = [signInDetail(r), ...(Object.hasOwn(r, 'unattendedBlock')
      ? [`hub may start unattended: ${r.unattendedBlock ? `no (${r.unattendedBlock})` : 'yes'}`]
      : [])].join('; ');
    if (r.signedIn) checks.push({ group: G, status: 'ok', label, detail });
    else if (r.kind === 'not-installed') checks.push({ group: G, status: 'info', label, detail, fix: 'run the installer with --server (it installs each AI for the AI account)' });
    else if (r.kind === 'skipped') checks.push({ group: G, status: 'info', label, detail });
    else if (r.kind === 'unreachable') checks.push({ group: G, status: 'fix', label, detail, fix: 'run the installer with --server again (it puts back the job wrapper and the sudo rule)' });
    else checks.push({ group: G, status: 'fix', label, detail, fix: `run the installer with --server (it asks for each missing sign-in), or:  sudo -iu ${user}  then  ${r.login}` });
  }
  return checks;
}
