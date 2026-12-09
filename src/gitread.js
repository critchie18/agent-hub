// AH-0266 (AH-0241 step 5): reading a git repository without running git.
//
// Once AI jobs run as their own user, the project folders are theirs to change, and a repository's
// own config can make git run any program (core.fsmonitor, filter drivers, hooks, include.path...).
// The hub's operator-side code therefore reads what it needs (the top folder, the origin URL)
// straight from the files, and runs git there only through safeGitStatus, which refuses when the
// repository's config names anything git could run.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** The top folder of the repository `dir` is in (the nearest folder with a .git entry), or null. */
export function findTop(dir = process.cwd()) {
  let d = path.resolve(dir);
  for (;;) {
    try {
      if (fs.existsSync(path.join(d, '.git'))) return d;
    } catch {
      // unreadable: keep going up
    }
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

/** The repository's git folder and its shared ("common") folder, or null. Handles worktrees (.git file). */
export function gitDirs(top) {
  if (!top) return null;
  const dotGit = path.join(top, '.git');
  let gitDir;
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) gitDir = dotGit;
    else {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!m) return null;
      gitDir = path.resolve(top, m[1]);
    }
  } catch {
    return null;
  }
  let common = gitDir;
  try {
    common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
  } catch {
    // not a linked worktree
  }
  return { gitDir, common };
}

/** Parses git config text into [{ section, subsection, key, value }] (enough for remotes and a risk scan). */
export function parseGitConfig(text, { unparsed = null } = {}) {
  const out = [];
  let section = '';
  let subsection = null;
  // A lone carriage return also ends a line here: git accepts it, so the scan must too (AH-0266).
  for (const raw of String(text).split(/\r\n|\r|\n/)) {
    const line = raw.replace(/^\s+/, '');
    if (!line || line[0] === '#' || line[0] === ';') continue;
    const head = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]\s*(.*)$/.exec(line);
    if (head) {
      const [, name, sub, rest] = head;
      const dot = name.indexOf('.');
      // [section.sub] is the old spelling of [section "sub"]
      section = (dot >= 0 ? name.slice(0, dot) : name).toLowerCase();
      subsection = sub !== undefined ? sub.replace(/\\(.)/g, '$1') : dot >= 0 ? name.slice(dot + 1).toLowerCase() : null;
      if (!rest.trim() || /^[#;]/.test(rest.trim())) continue;
      out.push(...parseGitConfig(`[x]\n${rest}`).map((e) => ({ ...e, section, subsection })));
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!kv) {
      unparsed?.push(line);
      continue;
    }
    if (/\\\s*$/.test(kv[2] ?? '')) unparsed?.push(line); // a value continued on the next line
    let value = kv[2] ?? 'true';
    value = value.replace(/\s+[#;].*$/, '').trim().replace(/^"(.*)"$/, '$1');
    out.push({ section, subsection, key: kv[1].toLowerCase(), value });
  }
  return out;
}

function repoConfigFiles(top) {
  const dirs = gitDirs(top);
  if (!dirs) return null;
  const out = [];
  for (const f of new Set([path.join(dirs.common, 'config'), path.join(dirs.gitDir, 'config.worktree')])) {
    try {
      out.push(fs.readFileSync(f, 'utf8'));
    } catch {
      // missing file: nothing from it
    }
  }
  return out;
}

function repoConfigEntries(top, options) {
  const texts = repoConfigFiles(top);
  return texts && texts.flatMap((t) => parseGitConfig(t, options));
}

/** The user's and the system's own git config files (not the repository's), as git reads them. */
export function userGitConfigFiles(env = process.env) {
  const home = env.HOME || env.USERPROFILE || '';
  const xdg = env.XDG_CONFIG_HOME || (home && path.join(home, '.config'));
  return [
    ...(env.GIT_CONFIG_NOSYSTEM ? [] : [env.GIT_CONFIG_SYSTEM || '/etc/gitconfig']),
    ...(env.GIT_CONFIG_GLOBAL ? [env.GIT_CONFIG_GLOBAL] : [xdg && path.join(xdg, 'git', 'config'), home && path.join(home, '.gitconfig')]),
  ].filter(Boolean);
}

/** Applies url.<base>.insteadOf the way git does: the longest matching prefix wins. */
export function rewriteUrl(url, entries) {
  let best = null;
  for (const e of entries) {
    if (e.section !== 'url' || e.key !== 'insteadof' || e.subsection === null || !e.value) continue;
    if (url.startsWith(e.value) && (!best || e.value.length > best.from.length)) best = { from: e.value, to: e.subsection };
  }
  return best ? best.to + url.slice(best.from.length) : url;
}

/**
 * Reads one config file and the files its include.path entries name, in git's order (an included
 * file's entries sit where the include line is). Only reads files; never runs anything. includeIf
 * is not followed: its conditions need git's own evaluation, so entries behind one stay unread.
 * git stops at 10 levels of includes; so does this.
 */
export function readConfigWithIncludes(file, { read = (f) => fs.readFileSync(f, 'utf8'), home = process.env.HOME || process.env.USERPROFILE || '', depth = 0 } = {}) {
  let text;
  try {
    text = read(file);
  } catch {
    return []; // missing file: nothing from it (git also skips a missing include)
  }
  const out = [];
  for (const e of parseGitConfig(text)) {
    if (e.section === 'include' && e.subsection === null && e.key === 'path' && e.value) {
      if (depth >= 10) continue;
      let inc = e.value.replace(/^~(?=$|[\\/])/, home);
      inc = path.resolve(path.dirname(file), inc);
      out.push(...readConfigWithIncludes(inc, { read, home, depth: depth + 1 }));
      continue;
    }
    out.push(e);
  }
  return out;
}

/**
 * The URL of the repository's "origin" remote, read from its config files, or null. Never runs git.
 * Like git remote get-url, include.path files are read and url.<base>.insteadOf rewrites from any
 * config level are applied.
 */
export function readOriginUrl(dir = process.cwd(), { userFiles = userGitConfigFiles() } = {}) {
  const dirs = gitDirs(findTop(dir));
  if (!dirs) return null;
  const repoFiles = [...new Set([path.join(dirs.common, 'config'), path.join(dirs.gitDir, 'config.worktree')])];
  const all = [...userFiles, ...repoFiles].flatMap((f) => readConfigWithIncludes(f));
  // git remote get-url gives the first url when origin has several (the rest are push mirrors).
  const url = all.find((e) => e.section === 'remote' && e.subsection === 'origin' && e.key === 'url');
  return url ? rewriteUrl(url.value, all) : null;
}

// Config that can make git run a program, or pull in more config from elsewhere.
const RISKY = [
  (e) => e.section === 'core' && ['fsmonitor', 'hookspath', 'sshcommand', 'pager', 'editor', 'askpass', 'gitproxy', 'worktree'].includes(e.key),
  (e) => ['filter', 'diff', 'merge', 'include', 'includeif', 'credential', 'gpg', 'uploadpack', 'receivepack', 'alias', 'sequence', 'protocol'].includes(e.section),
  (e) => e.section === 'pager' || e.section === 'remote' && ['uploadpack', 'receivepack', 'proxy', 'vcs'].includes(e.key),
];

// Words that only appear in config that can run a program or pull in more config. Checked on the raw
// text too, so syntax the parser reads differently from git still fails closed.
const RISKY_WORDS = /fsmonitor|hookspath|sshcommand|askpass|gitproxy|uploadpack|receivepack|textconv|\[\s*(filter|diff|merge|include|includeif|credential|alias|pager|sequence|gpg|protocol)\b/i;

/** What in the repository's own config could make git run a program, or null when nothing does. */
export function riskyGitConfig(dir) {
  const top = findTop(dir);
  const texts = repoConfigFiles(top);
  if (!texts) return null;
  const unparsed = [];
  const entries = repoConfigEntries(top, { unparsed });
  if (unparsed.length) return `a config line hub can't read safely (${JSON.stringify(unparsed[0].slice(0, 60))})`;
  const word = texts.map((t) => RISKY_WORDS.exec(t)).find(Boolean);
  const hit = entries.find((e) => RISKY.some((r) => r(e)));
  if (hit) return `${hit.section}${hit.subsection !== null ? `.${hit.subsection}` : ''}.${hit.key}`;
  return word ? `config text "${word[0]}"` : null;
}

/** Settings given to every git command hub still runs in a project folder: no fsmonitor, no hooks. */
export const SAFE_GIT_ARGS = Object.freeze(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false']);

/** Does the repository have submodules (a .gitmodules file, or submodule repositories in its git folder)? */
export function hasSubmodules(top) {
  const dirs = gitDirs(top);
  if (fs.existsSync(path.join(top, '.gitmodules'))) return true;
  try {
    return Boolean(dirs) && fs.readdirSync(path.join(dirs.common, 'modules')).length > 0;
  } catch {
    return false;
  }
}

/** Is the repository a linked worktree, or does it have linked worktrees? Moving either breaks the links. */
export function hasLinkedWorktrees(top) {
  const dirs = gitDirs(top);
  if (!dirs) return false;
  if (dirs.gitDir !== path.join(top, '.git')) return true;
  try {
    return fs.readdirSync(path.join(dirs.common, 'worktrees')).length > 0;
  } catch {
    return false;
  }
}

/**
 * Can anyone but this user change the repository's folders or git config? Then its config could
 * change between our scan and git reading it, so git must not run here as this user (AH-0266). A
 * named ACL entry shows in the group write bit (the ACL mask), so shared folders count as shared.
 * On Windows (no uids) nothing is shared this way.
 */
export function sharedWithOthers(top, { stat = fs.statSync, uid = typeof process.getuid === 'function' ? process.getuid() : null } = {}) {
  if (uid === null) return false;
  const dirs = gitDirs(top);
  if (!dirs) return true;
  const paths = [path.dirname(top), top, dirs.gitDir, dirs.common, path.join(dirs.common, 'config'), path.join(dirs.gitDir, 'config.worktree')];
  for (const p of new Set(paths)) {
    let st;
    try {
      st = stat(p);
    } catch (e) {
      if (e.code === 'ENOENT' && p.endsWith('config.worktree')) continue;
      return true;
    }
    // The parent folder only matters if someone else could rename the repository away and back.
    if (p === path.dirname(top) ? (st.mode & 0o022) !== 0 && !(st.mode & 0o1000) : st.uid !== uid || (st.mode & 0o022) !== 0) return true;
  }
  return false;
}

/**
 * Changed files in the repository at `dir` (git status --porcelain), or null when unknown: not a
 * repository, git failed, the repository's own config could make git run a program, or another
 * user can change the repository (an AI account's shared folder), where no scan can be trusted.
 */
export function safeGitStatus(dir, { run = (args, opts) => execFileSync('git', args, opts).toString(), shared = sharedWithOthers } = {}) {
  const top = findTop(dir);
  if (!top || shared(top) || riskyGitConfig(top) || hasSubmodules(top)) return null;
  try {
    // Never look inside submodules: their own config could define filters too.
    const out = run([...SAFE_GIT_ARGS, '-C', top, 'status', '--porcelain', '--ignore-submodules=all'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    return out.split('\n').filter((l) => l.trim()).map((l) => l.slice(3));
  } catch {
    return null;
  }
}
