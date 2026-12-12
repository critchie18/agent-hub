import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { JOB_WRAPPER, brokerSocketSetting, runAsSetting } from './jobs.js';
import { restrictedGitHubMode } from './github-mode.js';
import { VENDOR_COMMAND, resolveRunner, vendorInvocation, vendorEnv } from './native-runner.js';
import { vendorPolicyBlock } from './signin-guard.js';

/**
 * AH-0241 step 4: starting AI jobs, and their sign-in and usage checks, as a separate user
 * (jobs.runAs) through the root-owned wrapper scripts/hub-job, installed as WRAPPER.
 * runAsBlock in jobs.js says whether that is set up.
 */
export const WRAPPER = JOB_WRAPPER;

/**
 * The folder in the AI user's home where the wrapper (scripts/hub-job, jobs="$home/.hub-jobs") saves
 * each job's instructions. A runner whose file tools need a folder named (Claude's --add-dir) names this one.
 */
export const JOB_FILES_DIR = '.hub-jobs';
export const jobFilesDir = (home) => path.join(home, JOB_FILES_DIR);

/** The user AI jobs run as, or "" for the user running hub (or when the setting is wrong: runAsBlock stops jobs then). */
export function jobUser(config) {
  try {
    return runAsSetting(config);
  } catch {
    return '';
  }
}

/**
 * The AI user's home folder, the one the wrapper gives its jobs (HOME from getent). Throws when the
 * user can't be looked up, so no job starts with rules built for the wrong home.
 */
export function jobUserHome(user, { lookup = (u) => execFileSync('getent', ['passwd', u], { encoding: 'utf8' }) } = {}) {
  let home = '';
  try {
    home = String(lookup(user)).split('\n')[0].split(':')[5] || '';
  } catch {
    // reported below
  }
  if (!home.startsWith('/')) throw new Error(`Couldn't find the home folder of jobs.runAs user "${user}" (getent passwd), so no job starts.`);
  return home;
}

/** The command that runs `cmd args` once as the AI user (sign-in and usage checks). */
function argumentsFor(agent, config, identity) {
  const settings = config?.agents?.[agent];
  const roots = settings && Object.hasOwn(settings, 'installRoots') ? settings.installRoots : [];
  return ['--roots', JSON.stringify(roots), ...(identity ? ['--identity', identity] : [])];
}

export function asJobUser(user, cmd, args, { wrapper = WRAPPER, timeoutMs = 60000, config, identity } = {}) {
  // The wrapper enforces the deadline as the AI user: hub can't signal that user's processes (AH-0241).
  const secs = Math.min(600, Math.max(1, Math.ceil(timeoutMs / 1000)));
  const agent = Object.keys(VENDOR_COMMAND).find((key) => VENDOR_COMMAND[key] === cmd);
  return ['/usr/bin/sudo', ['-n', '-u', user, wrapper, 'run', '--cmd', cmd, '--timeout', String(secs),
    ...argumentsFor(agent, config, identity), '--', ...args]];
}

/** The command that starts an AI job as the AI user. Its instructions file goes on standard input. */
export function startAsJobUser(user, { cmd, runId, promptFile, args, config, env = process.env, wrapper = WRAPPER, identity }) {
  const github = restrictedGitHubMode(env.HUB_GITHUB);
  const agent = Object.keys(VENDOR_COMMAND).find((key) => VENDOR_COMMAND[key] === cmd);
  return ['/usr/bin/sudo', [
    '-n', '-u', user, wrapper, 'start', '--cmd', cmd, '--run', runId, '--prompt-file', promptFile,
    ...argumentsFor(agent, config, identity), '--broker', brokerSocketSetting(config), ...(github ? ['--github', github] : []), '--', ...args,
  ]];
}

/** Validate as the selected Linux user before considering a lease. The wrapper exposes only a digest. */
export function resolveLocalRunner(agent, { env = process.env, config, user = jobUser(config), ...options } = {}) {
  if (!user) return resolveRunner(agent, { env, config, ...options });
  try {
    const identity = execFileSync('/usr/bin/sudo', [
      '-n', '-u', user, WRAPPER, 'verify', '--cmd', VENDOR_COMMAND[agent], ...argumentsFor(agent, config),
    ], { env: vendorEnv(agent, env), encoding: 'utf8', timeout: 3000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (/^[0-9a-f]{64}$/.test(identity)) return { ok: true, identity, user };
  } catch (error) {
    const known = ['not installed', 'runner location is unverified', 'runner launcher is unsupported or modified',
      'invalid agents.' + agent + '.installRoots'];
    const reason = String(error.stderr || '').split(/\r?\n/).find((line) => known.includes(line));
    if (reason) return { ok: false, reason };
  }
  return { ok: false, reason: 'could not verify the runner as the jobs.runAs user' };
}

export function resolveProbe(agent, options = {}) {
  const blocked = vendorPolicyBlock(agent, options.env);
  return blocked ? { ok: false, reason: blocked } : resolveLocalRunner(agent, options);
}

export function probeInvocation(agent, descriptor, args, { env = process.env, config, timeoutMs } = {}) {
  if (!descriptor.user) return vendorInvocation(agent, descriptor, args, env);
  const [executable, argv] = asJobUser(descriptor.user, VENDOR_COMMAND[agent], args, {
    config, identity: descriptor.identity, timeoutMs,
  });
  return { executable, args: argv, options: { shell: false, env: vendorEnv(agent, env) } };
}
