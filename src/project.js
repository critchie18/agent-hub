import path from 'node:path';
import { normalizeName } from './store.js';
import { findTop } from './gitread.js';

/** The top folder of the git repository `cwd` is in, or null. */
export function gitTop(cwd = process.cwd()) {
  // AH-0241: a brokered command runs as the operator; never run git in a folder an AI can change
  // (a repository's own config can make git run any program, e.g. core.fsmonitor).
  // Elsewhere it's found from the files, without running git (AH-0266).
  if (process.env.HUB_BROKERED === '1') return null;
  return findTop(cwd);
}

/**
 * Which project are we in? --project flag, then HUB_PROJECT, then the git
 * repository's folder name, then the current folder's name.
 */
export function resolveProject(flag, cwd = process.cwd()) {
  if (flag) return normalizeName(flag, 'project');
  if (process.env.HUB_PROJECT) return normalizeName(process.env.HUB_PROJECT, 'project');
  let dir = cwd;
  if (process.env.HUB_BROKERED === '1') {
    // AH-0241: run by the broker as the operator, in the broker's own folder. Without a folder of
    // its own (cwd is that folder), use the project the job worked out; with one (an MCP call's
    // folder), its name. Never git here: the folder is the AI's to change.
    if (cwd === process.cwd() && process.env.HUB_DEFAULT_PROJECT) return normalizeName(process.env.HUB_DEFAULT_PROJECT, 'project');
    return normalizeName(path.basename(dir) || 'general', 'project');
  }
  // The repository's top folder, found without running git (AH-0266); else the folder itself.
  dir = findTop(cwd) || cwd;
  return normalizeName(path.basename(dir) || 'general', 'project');
}
