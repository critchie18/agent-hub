import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './version.js';
import { hubDir } from './config.js';
import { HubError } from './errors.js';

/**
 * The tool catalog (tools.json in the Agent Hub folder) plus your own choices on this
 * computer (~/.agent-hub/tools.json): which tools are on or off, and tools you added.
 * The installers read the same two files.
 */

export const METHODS = {
  windows: ['winget', 'npm', 'uv', 'script'],
  linux: ['apt', 'dnf', 'npm', 'uv', 'script'],
};
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const osKey = (platform = process.platform) => (platform === 'win32' ? 'windows' : 'linux');

export function catalogPath() {
  return process.env.AGENT_HUB_CATALOG || path.join(ROOT, 'tools.json');
}

export function loadCatalog(file = catalogPath()) {
  let cat;
  try {
    cat = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new HubError(`Couldn't read the tool catalog at ${file}: ${e.message}`);
  }
  if (!Array.isArray(cat.tools)) throw new HubError(`The tool catalog at ${file} has no "tools" list.`);
  return cat;
}

export function userFilePath(env = process.env) {
  return path.join(env.AGENT_HUB_HOME || hubDir(), 'tools.json');
}

/** Your choices; converts the older "installer-skip" file the first time. */
export function readUser(env = process.env) {
  const file = userFilePath(env);
  if (fs.existsSync(file)) {
    let u;
    try {
      u = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new HubError(`Your tool settings file (${file}) isn't valid JSON: ${e.message}\nFix it, or delete it to start over.`);
    }
    return { on: [...(u.on || [])], off: [...(u.off || [])], tools: [...(u.tools || [])] };
  }
  const user = { on: [], off: [], tools: [] };
  const old = path.join(path.dirname(file), 'installer-skip');
  if (fs.existsSync(old)) {
    for (const line of fs.readFileSync(old, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
      if (line.startsWith('+')) user.on.push(line.slice(1));
      else user.off.push(line);
    }
    writeUser(user, env);
    fs.renameSync(old, `${old}.migrated`);
  }
  return user;
}

export function writeUser(user, env = process.env) {
  const file = userFilePath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const out = {
    comment: 'Your Agent Hub tool choices on this computer. Change them with: hub tools on <name> / hub tools off <name> / hub tools add / hub tools remove',
    on: [...new Set(user.on)],
    off: [...new Set(user.off)],
    tools: user.tools,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n');
}

/** Checks a tool you add yourself. Returns the cleaned-up entry or throws HubError. */
export function validateCustomTool(t, catalog) {
  const problems = [];
  if (!t || typeof t !== 'object') throw new HubError('A tool must be an object.');
  if (!NAME_RE.test(t.name || '')) problems.push('name: lowercase letters, numbers and dashes only (e.g. "my-tool")');
  const taken = new Set(catalog.tools.flatMap((c) => [c.name, ...(c.aliases || [])]));
  if (taken.has(t.name)) problems.push(`name: "${t.name}" is already a built-in tool (use  hub tools on ${t.name}  instead)`);
  let any = false;
  for (const os of ['windows', 'linux']) {
    const spec = t[os];
    if (spec == null) continue;
    const keys = Object.keys(spec);
    const unknown = keys.filter((k) => !METHODS[os].includes(k));
    if (unknown.length) problems.push(`${os}: unknown install method(s) ${unknown.join(', ')} (use: ${METHODS[os].join(', ')})`);
    for (const k of ['winget', 'npm', 'uv']) if (k in spec && (typeof spec[k] !== 'string' || !spec[k].trim())) problems.push(`${os}.${k}: must be a package name`);
    for (const k of ['apt', 'dnf']) {
      if (k in spec && (!Array.isArray(spec[k]) || !spec[k].length || spec[k].some((x) => typeof x !== 'string' || !/^[\w.+:-]+$/.test(x)))) {
        problems.push(`${os}.${k}: must be a list of package names`);
      }
    }
    if ('script' in spec && !/^https:\/\/\S+$/.test(spec.script || '')) problems.push(`${os}.script: must be an https:// address`);
    if (keys.some((k) => METHODS[os].includes(k))) any = true;
  }
  if (!any) problems.push('give at least one way to install it (for example --winget <id> or --apt <package>)');
  if (t.command != null && !/^[\w.+-]+$/.test(t.command)) problems.push('command: the program name only (e.g. "mytool")');
  if (problems.length) throw new HubError(`Can't add "${t.name || '?'}":\n  - ${problems.join('\n  - ')}`);
  const clean = { name: t.name, description: String(t.description || t.name), default: t.default !== false };
  for (const os of ['windows', 'linux']) if (t[os]) clean[os] = t[os];
  if (t.command) clean.command = t.command;
  return clean;
}

/** All tools for this system, in install order, with on/off and why. */
export function toolList({ catalog = loadCatalog(), user = readUser(), os = osKey() } = {}) {
  const cat = catalog.tools.filter((t) => t[os]);
  const mine = user.tools.filter((t) => t[os]).map((t) => ({ ...t, custom: true }));
  const firstSetup = cat.findIndex((t) => t.stage);
  const all = firstSetup === -1 ? [...cat, ...mine] : [...cat.slice(0, firstSetup), ...mine, ...cat.slice(firstSetup)];
  return all.map((t) => {
    let on;
    let why;
    if (user.off.includes(t.name)) { on = false; why = 'left out by you'; }
    else if (user.on.includes(t.name) && t.default === false) { on = true; why = 'added by you'; }
    else if (t.default === false) { on = false; why = 'off by default'; }
    else { on = true; why = t.custom ? 'your own tool' : 'on by default'; }
    return { ...t, on, why };
  });
}

/** Turns a name or alias into the tool's name; throws with the list of names if unknown. */
export function resolveName(name, catalog, user) {
  const n = String(name || '').trim().toLowerCase();
  for (const t of [...catalog.tools, ...user.tools]) {
    if (t.name === n || (t.aliases || []).includes(n)) return t.name;
  }
  const names = [...catalog.tools, ...user.tools].map((t) => t.name).join(' ');
  throw new HubError(`Unknown tool name: '${name}'.\nNames: ${names}`);
}

export function setOn(names, { env = process.env, catalog = loadCatalog() } = {}) {
  const user = readUser(env);
  const done = names.map((n) => resolveName(n, catalog, user));
  for (const n of done) { user.off = user.off.filter((x) => x !== n); user.on.push(n); }
  writeUser(user, env);
  return done;
}

export function setOff(names, { env = process.env, catalog = loadCatalog() } = {}) {
  const user = readUser(env);
  const done = names.map((n) => resolveName(n, catalog, user));
  for (const n of done) { user.on = user.on.filter((x) => x !== n); user.off.push(n); }
  writeUser(user, env);
  return done;
}

export function addTool(entry, { env = process.env, catalog = loadCatalog() } = {}) {
  const user = readUser(env);
  const clean = validateCustomTool(entry, catalog);
  user.tools = user.tools.filter((t) => t.name !== clean.name).concat(clean);
  user.off = user.off.filter((x) => x !== clean.name);
  if (clean.default === false) user.on = user.on.filter((x) => x !== clean.name);
  writeUser(user, env);
  return clean;
}

export function removeTool(name, { env = process.env, catalog = loadCatalog() } = {}) {
  const user = readUser(env);
  const n = String(name || '').trim().toLowerCase();
  if (!user.tools.some((t) => t.name === n)) {
    if (catalog.tools.some((t) => t.name === n || (t.aliases || []).includes(n))) {
      throw new HubError(`"${n}" is a built-in tool, so it can't be removed; to stop installing it:  hub tools off ${n}`);
    }
    throw new HubError(`You haven't added a tool called "${n}". See your tools with:  hub tools`);
  }
  user.tools = user.tools.filter((t) => t.name !== n);
  user.on = user.on.filter((x) => x !== n);
  user.off = user.off.filter((x) => x !== n);
  writeUser(user, env);
  return n;
}

/** Names that are off on this computer (your choice, or off by default and not added). */
export function offNames({ env = process.env } = {}) {
  try {
    return toolList({ user: readUser(env) }).filter((t) => !t.on).map((t) => t.name);
  } catch {
    return [];
  }
}

export function installerCommand(os = osKey()) {
  return os === 'windows'
    ? 'powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/critchie18/agent-hub/main/install.ps1 | iex"'
    : 'bash <(curl -fsSL https://raw.githubusercontent.com/critchie18/agent-hub/main/install.sh)';
}
