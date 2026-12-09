import { JOB_WRAPPER, brokerSocketSetting, runAsSetting } from './jobs.js';
import { restrictedGitHubMode } from './github-mode.js';

/**
 * AH-0241 step 4: starting AI jobs, and their sign-in and usage checks, as a separate user
 * (jobs.runAs) through the root-owned wrapper scripts/hub-job, installed as WRAPPER.
 * runAsBlock in jobs.js says whether that is set up.
 */
export const WRAPPER = JOB_WRAPPER;

/** The user AI jobs run as, or "" for the user running hub (or when the setting is wrong: runAsBlock stops jobs then). */
export function jobUser(config) {
  try {
    return runAsSetting(config);
  } catch {
    return '';
  }
}

/** The command that runs `cmd args` once as the AI user (sign-in and usage checks). */
export function asJobUser(user, cmd, args, { wrapper = WRAPPER } = {}) {
  return ['sudo', ['-n', '-u', user, wrapper, 'run', '--cmd', cmd, '--', ...args]];
}

/** The command that starts an AI job as the AI user. Its instructions file goes on standard input. */
export function startAsJobUser(user, { cmd, runId, promptFile, args, config, env = process.env, wrapper = WRAPPER }) {
  const github = restrictedGitHubMode(env.HUB_GITHUB);
  return ['sudo', [
    '-n', '-u', user, wrapper, 'start', '--cmd', cmd, '--run', runId, '--prompt-file', promptFile,
    '--broker', brokerSocketSetting(config), ...(github ? ['--github', github] : []), '--', ...args,
  ]];
}
