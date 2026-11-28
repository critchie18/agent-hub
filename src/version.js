import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** { version, commit, date, text } for this copy of hub. */
export function hubVersion() {
  let version = 'unknown';
  try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch { /* keep unknown */ }
  let commit = null;
  let date = null;
  try {
    const out = execFileSync('git', ['-C', ROOT, 'log', '-1', '--format=%h %cs'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      .toString().trim();
    [commit, date] = out.split(' ');
  } catch {
    // not a git checkout (or git missing): the number alone
  }
  const text = commit ? `hub ${version} (update ${commit}, ${date})` : `hub ${version}`;
  return { version, commit, date, text };
}
