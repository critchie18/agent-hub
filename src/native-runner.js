import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { authFilesFor } from './auth-storage.js';

export const VENDOR_COMMAND = Object.freeze({
  claude: 'claude', codex: 'codex', antigravity: 'agy', grok: 'grok', muse: 'muse',
});
const VENDOR_HOME = {
  claude: ['CLAUDE_CONFIG_DIR'], codex: ['CODEX_HOME'], antigravity: ['ANTIGRAVITY_HOME', 'GEMINI_CLI_HOME'],
  grok: ['GROK_HOME'], muse: ['MUSE_AUTH_PATH'],
};

const SHARED_ENV = [
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'LOGNAME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'PATHEXT',
  'TMP', 'TEMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
];
const JOB_ENV = [
  'CLOUDSDK_CONFIG', 'GH_CONFIG_DIR', 'SSH_AUTH_SOCK', 'HUB_HOME', 'HUB_PROJECT', 'HUB_DEFAULT_PROJECT',
  'HUB_GITHUB', 'HUB_STALE_HOURS', 'HUB_BROKER', 'HUB_CREDENTIALS', 'HUB_PROJECT_ID', 'GOOGLE_APPLICATION_CREDENTIALS',
];
export const RUNNER_ENV = new Set([...SHARED_ENV, ...JOB_ENV, ...Object.values(VENDOR_HOME).flat()]);
const SYNCED_DIR_RE = /(?:^|[\\/])(dropbox|onedrive(?: - [^\\/]+)?|google\s*drive|googledrive|icloud(?:\s*drive)?|mobile documents|nextcloud|syncthing|box\s*sync)(?:[\\/]|$)/i;
export const isSyncedPath = (file) => SYNCED_DIR_RE.test(file);

function envValue(env, key, windows) {
  if (Object.hasOwn(env, key)) return env[key];
  if (windows) return Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1];
}

export function vendorEnv(agent, env = process.env, { job = false, runId, museLauncher = false, platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const filtered = {};
  for (const key of [...SHARED_ENV, ...(VENDOR_HOME[agent] || []), ...(job ? JOB_ENV : [])]) {
    const value = envValue(env, key, windows);
    if (value !== undefined) filtered[key] = value;
  }
  if (job) {
    filtered.HUB_AGENT = agent;
    if (runId) filtered.HUB_RUN_ID = runId;
  } else {
    filtered.NO_COLOR = '1';
  }
  if (museLauncher) filtered.MUSE_NO_AUTO_UPDATE = '1';
  return filtered;
}

const NATIVE_MAGICS = {
  darwin: new Set(['feedface', 'cefaedfe', 'feedfacf', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca']),
};
const MUSE_SHA = {
  posix: 'ffb95b823e2a71f49ce98f9ddcb7cd7c731b77615aae9f5f253819c69453079f',
  win32: '4c6913af8d611bf41a72c17337a6c9e57a733943fb890dbaf3d8f9f06f27fde8',
};
// @openai/codex 0.177.0 from the npm registry.
const CODEX_SHA = new Set(['f9b71b1aa583ce0044f5b064997068db96696706e1922eff0dd071e25d9e6004']);
const MUSE_SHIM = [
  '@echo off', 'setlocal',
  '"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0.muse-launcher.ps1" %*',
  'exit /b %ERRORLEVEL%', '',
].join('\r\n');
const npmEntry = '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js"';
const CODEX_SHIM_BODY = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
  'CALL :find_dp0', '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"',
  ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
].join('\r\n') + '\r\n';
const CODEX_SHIMS = new Set([
  CODEX_SHIM_BODY + '"%_prog%"  ' + npmEntry + ' %*\r\n',
  CODEX_SHIM_BODY + 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  ' + npmEntry + ' %*\r\n',
]);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const metadata = (stat) => [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeMs, stat.ctimeMs];

function readBytes(file, length, io) {
  const fd = io.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const count = io.readSync(fd, bytes, 0, length, 0);
    return bytes.subarray(0, count);
  } finally {
    io.closeSync(fd);
  }
}

function nativeFormat(file, context) {
  const { io, platform } = context;
  const bytes = readBytes(file, 4096, io);
  if (platform === 'win32') {
    if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') return false;
    const offset = bytes.readUInt32LE(60);
    return offset >= 64 && offset + 24 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550;
  }
  const magic = bytes.subarray(0, 4).toString('hex');
  return platform === 'darwin' ? NATIVE_MAGICS.darwin.has(magic) : platform === 'linux' && magic === '7f454c46';
}

function contextFor({ env = process.env, home, platform = process.platform, io = fs,
  node = process.execPath, arch = process.arch, cwd = process.cwd(), codexFingerprints = CODEX_SHA, museFingerprints = MUSE_SHA } = {}) {
  const windows = platform === 'win32';
  const p = windows ? path.win32 : path.posix;
  const get = (key) => envValue(env, key, windows);
  const key = (file) => {
    let normalized = p.normalize(file);
    if (normalized.endsWith(p.sep) && normalized !== p.parse(normalized).root) normalized = normalized.slice(0, -1);
    return windows ? normalized.toLowerCase() : normalized;
  };
  const equal = (a, b) => key(a) === key(b);
  const inside = (dir, file) => {
    const rel = p.relative(key(dir), key(file));
    return rel && rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel);
  };
  const effectiveHome = home || get(windows ? 'USERPROFILE' : 'HOME') || os.homedir();
  const absolute = (file) => typeof file === 'string' && p.isAbsolute(file)
    && (!windows || /^[a-z]:[\\/]/i.test(file)) && !file.startsWith('//');
  return { io, platform, windows, p, get, equal, inside, key, absolute, arch, node, cwd,
    home: effectiveHome, env, codexFingerprints, museFingerprints, credentialFiles: null };
}

function installationRoot(value, c) {
  const { p, io, home, get, absolute, equal, inside } = c;
  const local = p.join(home, '.local');
  const shared = [
    '/bin', '/usr', '/usr/bin', '/usr/local', '/usr/local/bin', '/opt', '/var', '/tmp', '/home', '/Users',
    local, p.join(local, 'bin'), p.join(local, 'share'), p.join(home, '.config'),
    ...['APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'SYSTEMROOT', 'WINDIR'].map(get).filter(Boolean),
  ];
  if (get('APPDATA')) shared.push(p.join(get('APPDATA'), 'npm'));
  if (get('LOCALAPPDATA')) {
    shared.push(p.join(get('LOCALAPPDATA'), 'Programs'), p.join(get('LOCALAPPDATA'), 'Microsoft', 'WindowsApps'));
  }
  const safe = (file) => absolute(file) && !/[?*\x00-\x1f]|\$\{|\$[a-z_]\w*|%[^%]+%/i.test(file)
    && !equal(p.parse(file).root, file) && !equal(home, file) && !inside(file, home)
    && !shared.some((dir) => absolute(dir) && equal(dir, file)) && !isSyncedPath(file);
  if (!safe(value)) throw new Error('invalid root');
  const canonical = io.realpathSync(value);
  if (!safe(canonical) || !io.statSync(canonical).isDirectory()) throw new Error('invalid root');
  return { original: p.normalize(value), canonical };
}

function configuredRoots(agent, config, context) {
  const settings = config?.agents?.[agent];
  const values = settings && Object.hasOwn(settings, 'installRoots') ? settings.installRoots : [];
  if (!Array.isArray(values)) throw new Error('invalid roots');
  const roots = new Map();
  for (const value of values) {
    const root = installationRoot(value, context);
    const key = context.key(root.canonical);
    if (!roots.has(key)) roots.set(key, root);
  }
  return [...roots.values()];
}

export function installRootsBlock(agent, options = {}) {
  try {
    configuredRoots(agent, options.config, contextFor(options));
    return null;
  } catch {
    return 'invalid agents.' + agent + '.installRoots';
  }
}

function firstCandidate(command, c) {
  const { io, p, get, windows, absolute, cwd } = c;
  const extensions = windows ? (get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => /^\.[a-z\d]+$/i.test(ext)) : [''];
  for (const segment of (get('PATH') || '').split(p.delimiter)) {
    const dir = windows ? segment.trim().replace(/^"(.*)"$/, '$1') : segment;
    if (!dir) continue;
    for (const ext of extensions) {
      const file = p.join(absolute(dir) ? dir : p.resolve(cwd, dir), command + ext);
      try {
        return { file, stat: io.lstatSync(file), relative: !absolute(dir) };
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  return null;
}

function refuseCredentialFile(real, stat, c) {
  // A launcher or package file must never alias a known auth file, even by hard link.
  c.credentialFiles ??= Object.keys(VENDOR_COMMAND).flatMap((agent) =>
    authFilesFor(agent, { home: c.home, env: c.env, platform: c.platform }).flatMap(({ file }) => {
      try {
        const canonical = c.io.realpathSync(file);
        return [{ canonical, stat: c.io.statSync(canonical) }];
      } catch { return []; }
    }));
  if (c.credentialFiles.some(({ canonical, stat: auth }) =>
    c.equal(canonical, real) || (stat.ino && stat.ino === auth.ino && stat.dev === auth.dev))) {
    throw new Error('credential file cannot be a launcher');
  }
}

function inspect(file, c, files, { exact, under, executable = false, lexical = false } = {}) {
  const { absolute, io, equal, inside, windows } = c;
  if (!absolute(file) || isSyncedPath(file)) throw new Error('invalid path');
  const real = io.realpathSync(file);
  if (isSyncedPath(real) || (exact && !equal(exact, real)) || (under && !inside(under, real))
    || (lexical && !equal(real, file))) throw new Error('invalid resolved path');
  const stat = io.statSync(real);
  refuseCredentialFile(real, stat, c);
  if (!stat.isFile() || (executable && ((!windows && !(stat.mode & 0o111)) || !nativeFormat(real, c)))) {
    throw new Error('unsupported file');
  }
  files.push([file, real, ...metadata(io.lstatSync(file)), ...metadata(stat)]);
  return { real, stat };
}

function bounded(file, c, files, maximum) {
  const { real, stat } = inspect(file, c, files, { lexical: true });
  if (stat.size > maximum) throw new Error('file too large');
  const bytes = readBytes(real, maximum + 1, c.io);
  if (bytes.length !== stat.size) throw new Error('file changed');
  return bytes;
}

function npmCodex(file, prefix, c, files) {
  const { p, windows, platform, arch, equal, node } = c;
  const modules = p.join(prefix, ...(!windows ? ['lib'] : []), 'node_modules');
  const root = p.join(modules, '@openai', 'codex');
  const entry = p.join(root, 'bin', 'codex.js');
  if (windows) {
    const shim = inspect(file, c, files, { exact: p.join(prefix, 'codex.cmd') }).real;
    if (!CODEX_SHIMS.has(bounded(shim, c, files, 4096).toString())) throw new Error('unsupported shim');
  } else {
    inspect(file, c, files, { exact: entry });
  }
  const packageJson = JSON.parse(bounded(p.join(root, 'package.json'), c, files, 65536).toString());
  if (packageJson.name !== '@openai/codex' || packageJson.type !== 'module'
    || !['bin/codex.js', './bin/codex.js'].includes(packageJson.bin?.codex)
    || !c.codexFingerprints.has(digest(bounded(entry, c, files, 65536)))) throw new Error('unsupported package');
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  const target = { linux: 'unknown-linux-musl', darwin: 'apple-darwin', win32: 'pc-windows-msvc' }[platform];
  if (!cpu || !target) throw new Error('unsupported architecture');
  const optional = '@openai/codex-' + platform + '-' + arch;
  // These are the two supported npm placements for the optional package. Refuse
  // shadow packages closer to the entry point and custom exports redirecting resolution.
  const places = [p.join(root, 'bin', 'node_modules'), p.join(root, 'node_modules'), p.join(modules, '@openai', 'node_modules'), modules];
  const dist = places.find((dir) => {
    try {
      c.io.lstatSync(p.join(dir, optional));
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return false;
    }
  });
  if (!dist || ![modules, p.join(root, 'node_modules')].some((dir) => equal(dir, dist))) {
    throw new Error('unsupported platform package');
  }
  const platformRoot = p.join(dist, optional);
  const platformPackage = JSON.parse(bounded(p.join(platformRoot, 'package.json'), c, files, 65536).toString());
  if (platformPackage.name !== '@openai/codex'
      || (platformPackage.exports && platformPackage.exports['./package.json'] !== './package.json')) {
    throw new Error('unsupported platform metadata');
  }
  inspect(p.join(platformRoot, 'vendor', cpu + '-' + target, 'bin', windows ? 'codex.exe' : 'codex'),
    c, files, { lexical: true, executable: true });
  return { executable: inspect(node, c, files, { executable: true }).real, prefixArgs: [entry] };
}

function museScript(file, c, files) {
  const { p, windows, get } = c;
  const dir = p.dirname(file);
  const script = windows ? p.join(dir, '.muse-launcher.ps1') : file;
  if (windows && bounded(file, c, files, 4096).toString() !== MUSE_SHIM) throw new Error('unsupported shim');
  if (digest(bounded(script, c, files, 256 * 1024)) !== c.museFingerprints[windows ? 'win32' : 'posix']) {
    throw new Error('unsupported script');
  }
  const text = bounded(p.join(dir, '.muse-version'), c, files, 256).toString('utf8');
  const version = windows ? text.trim() : text.replace(/\n+$/, '');
  if (!/^[0-9]+\.[0-9]+\.[0-9]+-R[0-9]+(?:\.[0-9]+)?$/.test(version)) throw new Error('invalid version');
  inspect(p.join(dir, 'muse-bin-' + version + (windows ? '.exe' : '')), c, files, { lexical: true, executable: true });
  const root = windows ? (process.platform === 'win32' ? process.env.SystemRoot : get('SYSTEMROOT')) : null;
  const shell = windows ? p.join(root || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '/bin/bash';
  const systemShell = inspect(shell, c, files, { executable: true, lexical: windows });
  return { executable: systemShell.real, prefixArgs: windows
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script] : [script], museLauncher: true };
}

function grokBinary(file, root, c, files) {
  const { p, windows, equal, io } = c;
  const downloads = p.join(root, 'downloads');
  const bin = p.join(root, 'bin');
  const managed = p.join(bin, windows ? 'agent-host.exe' : 'agent-host');
  const location = inspect(file, c, files, { under: root }).real;
  const isDownload = (target, pattern) => equal(p.dirname(target), downloads) && pattern.test(p.basename(target));
  if (windows && equal(location, p.join(bin, 'grok.exe'))) {
    const native = inspect(file, c, files, { exact: location, executable: true });
    if (native.stat.size > 512 * 1024 * 1024) throw new Error('unsupported file size');
    const copy = fileHash(native.real, io, native.stat.size);
    const matches = (target) => {
      const original = inspect(target, c, files, { exact: target, executable: true });
      return original.stat.size === native.stat.size && copy === fileHash(original.real, io, native.stat.size);
    };
    let hostExists = false;
    try { hostExists = Boolean(io.lstatSync(managed)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (hostExists ? matches(managed) : io.readdirSync(downloads, { withFileTypes: true }).some((entry) =>
      entry.isFile() && /^grok-[\w.-]+\.exe$/i.test(entry.name) && matches(p.join(downloads, entry.name)))) return native.real;
  }
  if (!windows && isDownload(location, /^agent-host-[A-Za-z0-9][\w.-]*$/)) {
    inspect(managed, c, files, { exact: location });
    return inspect(file, c, files, { exact: location, executable: true }).real;
  }
  if (!windows && isDownload(location, /^grok-[A-Za-z0-9][\w.-]*$/)) {
    return inspect(file, c, files, { exact: location, executable: true }).real;
  }
  throw new Error('unsupported Grok layout');
}

function fileHash(file, io, size) {
  const hash = createHash('sha256');
  const fd = io.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let remaining = size;
    while (remaining > 0) {
      const count = io.readSync(fd, buffer, 0, Math.min(buffer.length, remaining), null);
      if (!count) throw new Error('file changed');
      hash.update(buffer.subarray(0, count));
      remaining -= count;
    }
    return hash.digest('hex');
  } finally {
    io.closeSync(fd);
  }
}

function layout(agent, file, roots, c) {
  const { p, windows, get, home, equal, inside } = c;
  const local = p.join(home, '.local');
  const localBin = p.join(local, 'bin');
  const exe = VENDOR_COMMAND[agent] + (windows ? '.exe' : '');
  const at = (dir, name = exe) => dir && equal(file, p.join(dir, name));
  for (const { original, canonical } of roots) {
    if (at(original) || at(canonical)) return agent === 'muse' && !windows
      ? { muse: p.join(canonical, exe) } : { exact: p.join(canonical, exe) };
  }
  const appdata = get('APPDATA');
  const localdata = get('LOCALAPPDATA');
  const programFiles = get('PROGRAMFILES');
  const programs = localdata && p.join(localdata, 'Programs');
  switch (agent) {
    case 'claude':
      if (at(localBin)) return windows ? { exact: file } : { claudeVersions: p.join(local, 'share', 'claude', 'versions') };
      break;
    case 'antigravity':
      if (windows
        ? at(localdata && p.join(localdata, 'agy', 'bin')) || at(programFiles && p.join(programFiles, 'Google', 'antigravity-cli'))
        : at(localBin)) return { exact: file };
      break;
    case 'codex': {
      if (windows && at(programs && p.join(programs, 'OpenAI', 'Codex', 'bin'))) return { exact: file };
      const matchesPrefix = (prefix) => windows ? at(prefix, 'codex.cmd') : at(p.join(prefix, 'bin'));
      const configured = roots.find(({ original, canonical }) => matchesPrefix(original) || matchesPrefix(canonical));
      if (configured) return { npm: configured.canonical };
      const prefixes = [];
      if (windows && appdata) prefixes.push(p.join(appdata, 'npm'));
      // A custom npm prefix identifies only the checked package layout, never a standalone exe.
      const npmPrefix = windows && get('NPM_CONFIG_PREFIX');
      if (npmPrefix && matchesPrefix(npmPrefix) && !prefixes.some(matchesPrefix)) {
        return { npm: installationRoot(npmPrefix, c).canonical };
      }
      if (!windows) {
        prefixes.push(local, '/usr', '/usr/local', '/opt/homebrew', p.join(home, '.npm-global'));
        const nvm = get('NVM_DIR') || p.join(home, '.nvm');
        const candidate = p.dirname(p.dirname(file));
        const base = p.join(nvm, 'versions', 'node');
        if (inside(base, candidate) && equal(base, p.dirname(candidate)) && /^v\d+\.\d+\.\d+$/.test(p.basename(candidate))) {
          prefixes.push(candidate);
        }
      }
      for (const prefix of prefixes) {
        if (matchesPrefix(prefix)) return { npm: prefix };
      }
      break;
    }
    case 'grok': {
      const grok = get('GROK_HOME') || p.join(home, '.grok');
      // Some server installations expose the managed command in ~/.local/bin.
      if (!windows && at(localBin) && c.io.lstatSync(file).isSymbolicLink()
          && equal(p.resolve(localBin, c.io.readlinkSync(file)), p.join(grok, 'bin', 'grok'))) {
        return { grok: installationRoot(grok, c).canonical };
      }
      if (at(p.join(grok, 'bin'))) return { grok: installationRoot(grok, c).canonical };
      const configured = roots.find(({ original, canonical }) => at(p.join(original, 'bin')) || at(p.join(canonical, 'bin')));
      if (configured) return { grok: configured.canonical };
      break;
    }
    case 'muse': {
      const name = windows ? 'muse.cmd' : 'muse';
      const configured = roots.find(({ original, canonical }) => at(original, name) || at(canonical, name));
      if (configured) return { muse: p.join(configured.canonical, name) };
      const dir = windows ? programs && p.join(programs, 'muse') : localBin;
      if (at(dir, name)) return { muse: file };
      break;
    }
  }
  return null;
}

export function resolveRunner(agent, options = {}) {
  const { config } = options;
  const reason = (message) => ({ ok: false, reason: message });
  if (!Object.hasOwn(VENDOR_COMMAND, agent)) return reason('not installed');
  const c = contextFor(options);
  let roots;
  try {
    roots = configuredRoots(agent, config, c);
  } catch {
    return reason('invalid agents.' + agent + '.installRoots');
  }
  let candidate;
  let form;
  try {
    candidate = firstCandidate(VENDOR_COMMAND[agent], c);
    if (!candidate) return reason('not installed');
    if (!candidate.relative && !isSyncedPath(candidate.file)) form = layout(agent, candidate.file, roots, c);
  } catch {
    // Do not fall through to another PATH candidate when inspection fails.
  }
  if (!form) return reason('runner location is unverified');
  const { file, stat } = candidate;
  const files = [];
  try {
    if (!c.windows && !(stat.isSymbolicLink() || stat.mode & 0o111)) throw new Error('not executable');
    let invocation;
    if (form.npm) invocation = npmCodex(file, form.npm, c, files);
    else if (form.grok) invocation = { executable: grokBinary(file, form.grok, c, files) };
    else if (form.claudeVersions && !c.equal(c.io.realpathSync(file), file)) {
      invocation = { executable: inspect(file, c, files, { under: form.claudeVersions, executable: true }).real };
    } else if (form.muse) {
      const { real } = inspect(file, c, files, { exact: form.muse });
      invocation = !c.windows && nativeFormat(real, c) ? { executable: real } : museScript(real, c, files);
    } else {
      invocation = { executable: inspect(file, c, files, { exact: form.exact || file, executable: true }).real };
    }
    return { ok: true, prefixArgs: [], ...invocation, identity: JSON.stringify(files) };
  } catch {
    return reason('runner launcher is unsupported or modified');
  }
}

export function vendorInvocation(agent, descriptor, args, env, options) {
  return {
    executable: descriptor.executable,
    args: [...descriptor.prefixArgs, ...args],
    options: { shell: false, env: vendorEnv(agent, env, { ...options, museLauncher: descriptor.museLauncher }) },
  };
}
