import os from 'node:os';
import path from 'node:path';

export function getEnvInsensitive(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

export const CONFIG_DIR_ENVS = {
  claude: ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  antigravity: ['ANTIGRAVITY_HOME', 'GEMINI_CLI_HOME'],
  grok: ['GROK_HOME'],
  muse: ['MUSE_AUTH_PATH'],
};

/** Known auth / credential file locations for each runner. */
export function authFilesFor(agent, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const xdgConfig = getEnvInsensitive(env, 'XDG_CONFIG_HOME') || p.join(home, '.config');
  switch (agent) {
    case 'claude': {
      const dir = getEnvInsensitive(env, 'CLAUDE_CONFIG_DIR') || p.join(home, '.claude');
      return [
        { file: p.join(dir, '.credentials.json'), dedicated: true },
        { file: p.join(dir, 'credentials.json'), dedicated: true },
        { file: getEnvInsensitive(env, 'CLAUDE_CONFIG_DIR') ? p.join(dir, '.claude.json') : p.join(home, '.claude.json'), dedicated: false },
      ];
    }
    case 'codex': {
      const dir = getEnvInsensitive(env, 'CODEX_HOME') || p.join(home, '.codex');
      return [
        { file: p.join(dir, 'auth.json'), dedicated: true },
      ];
    }
    case 'antigravity': {
      const geminiDir = getEnvInsensitive(env, 'GEMINI_CLI_HOME') || p.join(home, '.gemini');
      const agyDir = getEnvInsensitive(env, 'ANTIGRAVITY_HOME') || p.join(geminiDir, 'antigravity-cli');
      return [
        { file: p.join(geminiDir, 'oauth_creds.json'), dedicated: true },
        { file: p.join(geminiDir, 'google_accounts.json'), dedicated: true },
        { file: p.join(agyDir, 'auth.json'), dedicated: true },
        { file: p.join(agyDir, 'credentials.json'), dedicated: true },
      ];
    }
    case 'grok': {
      const dir = getEnvInsensitive(env, 'GROK_HOME') || p.join(home, '.grok');
      return [
        { file: p.join(dir, 'auth.json'), dedicated: true },
        { file: p.join(dir, 'credentials.json'), dedicated: true },
        { file: p.join(dir, 'session.json'), dedicated: true },
      ];
    }
    case 'muse': {
      const custom = getEnvInsensitive(env, 'MUSE_AUTH_PATH');
      return [
        ...(custom ? [{ file: custom, dedicated: true }] : []),
        { file: p.join(home, '.muse', 'auth.json'), dedicated: true },
        { file: p.join(home, '.muse', 'credentials.json'), dedicated: true },
        { file: p.join(xdgConfig, 'muse', 'auth.json'), dedicated: true },
        { file: p.join(xdgConfig, 'muse', 'credentials.json'), dedicated: true },
      ];
    }
    default:
      return [];
  }
}

