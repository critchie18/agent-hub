import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const jobBin = fileURLToPath(new URL('./job-bin', import.meta.url));

function canonical(dir) {
  let resolved;
  try { resolved = realpathSync(dir); } catch { resolved = path.resolve(dir); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// Both the wrapper and Hub's internal API client need the underlying CLI.
// Leave the runner's PATH intact so shell commands still encounter the guard.
export function ghEnv(env = process.env) {
  const child = { ...env };
  const keys = Object.keys(child).filter((key) => key.toUpperCase() === 'PATH');
  const search = child.PATH ?? child[keys[0]] ?? '';
  for (const key of keys) delete child[key];
  const here = canonical(jobBin);
  child.PATH = search.split(path.delimiter)
    .filter((dir) => dir && canonical(dir) !== here).join(path.delimiter);
  return child;
}
