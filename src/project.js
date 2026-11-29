import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { normalizeName } from './store.js';

/** The top folder of the git repository `cwd` is in, or null. */
export function gitTop(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || null;
  } catch {
    return null;
  }
}

/**
 * Which project are we in? --project flag, then HUB_PROJECT, then the git
 * repository's folder name, then the current folder's name.
 */
export function resolveProject(flag, cwd = process.cwd()) {
  if (flag) return normalizeName(flag, 'project');
  if (process.env.HUB_PROJECT) return normalizeName(process.env.HUB_PROJECT, 'project');
  let dir = cwd;
  try {
    dir = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .trim() || cwd;
  } catch {
    // not a git repository (or git isn't installed): use the folder name
  }
  return normalizeName(path.basename(dir) || 'general', 'project');
}
