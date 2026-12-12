import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { JOB_WRAPPER, brokerSocketSetting, runAsSetting } from './jobs.js';
import { restrictedGitHubMode } from './github-mode.js';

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
export function asJobUser(user, cmd, args, { wrapper = WRAPPER, timeoutMs = 60000 } = {}) {
  // The wrapper enforces the deadline as the AI user: hub can't signal that user's processes (AH-0241).
  const secs = Math.min(600, Math.max(1, Math.ceil(timeoutMs / 1000)));
  return ['sudo', ['-n', '-u', user, wrapper, 'run', '--cmd', cmd, '--timeout', String(secs), '--', ...args]];
}

/** The command that starts an AI job as the AI user. Its instructions file goes on standard input. */
export function startAsJobUser(user, { cmd, runId, promptFile, args, config, env = process.env, wrapper = WRAPPER }) {
  const github = restrictedGitHubMode(env.HUB_GITHUB);
  return ['sudo', [
    '-n', '-u', user, wrapper, 'start', '--cmd', cmd, '--run', runId, '--prompt-file', promptFile,
    '--broker', brokerSocketSetting(config), ...(github ? ['--github', github] : []), '--', ...args,
  ]];
}
