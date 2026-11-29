import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { SERVER_NAME } from './mcp.js';

/**
 * Claude Desktop (the Windows and Mac app) keeps its own MCP settings, separate from Claude Code:
 * claude_desktop_config.json. When installed from the Microsoft Store or winget (MSIX), Windows
 * gives the app a private copy of %APPDATA% under %LOCALAPPDATA%\Packages\Claude_*\LocalCache\Roaming,
 * so hub writes to both places. Skills can't be added by a file: you upload a zip once
 * (Customize > Skills), so hub writes that zip for you.
 */

export function claudeDesktopConfigFiles({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const dir = path.join(home, 'Library', 'Application Support', 'Claude');
    return fs.existsSync(dir) ? [path.join(dir, 'claude_desktop_config.json')] : [];
  }
  if (platform !== 'win32') return [];
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const files = [];
  let packages = [];
  try {
    packages = fs.readdirSync(path.join(local, 'Packages')).filter((d) => /^Claude_/i.test(d));
  } catch {
    // no Store apps folder
  }
  for (const p of packages) files.push(path.join(local, 'Packages', p, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
  const installed = packages.length || fs.existsSync(path.join(appData, 'Claude')) || fs.existsSync(path.join(local, 'AnthropicClaude'));
  if (installed) files.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
  return files;
}

/**
 * Adds (or updates) hub's MCP server in Claude Desktop's settings text, keeping everything else.
 * Returns { text, result }: 'added' | 'updated' | 'unchanged' | 'manual' (not valid JSON).
 */
export function addDesktopServer(jsonText, command) {
  const text = String(jsonText ?? '');
  let cfg;
  try {
    cfg = text.trim() ? JSON.parse(text) : {};
  } catch {
    return { text, result: 'manual' };
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return { text, result: 'manual' };
  const servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' && !Array.isArray(cfg.mcpServers) ? cfg.mcpServers : {};
  const want = { command: command[0], args: command.slice(1) };
  const had = servers[SERVER_NAME];
  if (had && JSON.stringify({ command: had.command, args: had.args }) === JSON.stringify(want) && Object.keys(had).length === 2) {
    return { text, result: 'unchanged' };
  }
  cfg.mcpServers = { ...servers, [SERVER_NAME]: want };
  return { text: `${JSON.stringify(cfg, null, 2)}\n`, result: had ? 'updated' : 'added' };
}

/** Writes hub's server into every Claude Desktop settings file on this computer. */
export function setupClaudeDesktop({ command, home, env, platform } = {}) {
  return claudeDesktopConfigFiles({ home, env, platform }).map((file) => {
    let before = '';
    try {
      before = fs.readFileSync(file, 'utf8');
    } catch {
      // not there yet
    }
    const r = addDesktopServer(before, command);
    if (r.result === 'added' || r.result === 'updated') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, r.text);
    }
    return { what: 'Claude Desktop: hub tools (MCP server "agent-hub")', file, result: r.result };
  });
}

// ---- a small zip writer (deflate), so the skill can be uploaded without extra tools ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip archive of { 'folder/file': Buffer|string } (fixed timestamp, so the same content gives the same file). */
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = (2026 - 1980) << 9 | 1 << 5 | 1;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

/** Writes the agent-hub skill as a zip to upload in Claude Desktop (Customize > Skills). */
export function writeSkillZip(file, skillText) {
  const zip = makeZip({ 'agent-hub/SKILL.md': skillText });
  let had = null;
  try {
    had = fs.readFileSync(file);
  } catch {
    // first time
  }
  if (had && had.equals(zip)) return 'unchanged';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, zip);
  return had ? 'updated' : 'created';
}
