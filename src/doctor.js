import fs from 'node:fs';
import { findTop, readOriginUrl } from './gitread.js';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { connectionPlan, checkGoogleLogin } from './db.js';
import { enableCodexNetwork, newestCodexModel, readCodexModelCaches, setCodexModel, globalInstructionFiles, installClaudeHooks, skillFiles, MCP_CLIENTS } from './agents.js';
import { claudeDesktopConfigFiles } from './desktop.js';
import { readConfig } from './config.js';
import { MODEL_LISTS, chosenModels } from './models.js';
import { githubHandles } from './github-mentions.js';
import { formatUsageWindows, usageWindowSettings, USAGE_WINDOWS_LABEL } from './usage-windows.js';
import { explain } from './explain.js';
import { listConfigSettings, parallelCapSettings } from './settings.js';
import { runAsBlock, runAsSetting } from './jobs.js';
import { resolveProbe, probeInvocation } from './runas.js';
import { hubVersion } from './version.js';
import { offNames } from './tools.js';
import { resolveRunner, vendorInvocation, VENDOR_COMMAND } from './native-runner.js';
import {
  RUNNER_ORDER, apiKeyVarsSet, checkCliSignIn, createSignInCheck, checkCopiedAuth, detectCiOrCloud, isUnattendedAllowed, signInBlock, grokModelsProblem, runnerConfigBlock, vendorPolicyBlock,
} from './signin-guard.js';

/** Finds a program on PATH (with Windows .exe/.cmd extensions). Returns its full path or null. */
export function which(cmd, env = process.env, platform = process.platform) {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map((e) => e.toLowerCase()) : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, cmd + e);
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/**
 * How to start a program. Windows .cmd/.bat launchers (npm.cmd, muse.cmd...) can't be started
 * directly, and Node warns about passing arguments with shell: true, so run them through
 * cmd.exe with the command line quoted here. Returns [file, args, extraOptions].
 */
export function launch(exe, args, platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(exe)) return [exe, args, {}];
  const q = (a) => (/^[\w.:\\/=@+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`);
  const line = [exe, ...args].map(q).join(' ');
  return [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true }];
}

/**
 * Where vendor installers put their commands when PATH doesn't (yet) include them.
 * Returns the folder holding `cmd`, or null.
 */
export function findOffPath(cmd, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const win = platform === 'win32';
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const dirs = win
    ? [path.join(home, '.local', 'bin'), path.join(home, `.${cmd}`, 'bin'), path.join(local, 'Programs', cmd), path.join(local, 'Programs', cmd, 'bin'),
      path.join(local, cmd, 'bin'), path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm')]
    : [path.join(home, '.local', 'bin'), path.join(home, 'bin'), path.join(home, `.${cmd}`, 'bin'), path.join(home, `.${cmd}`)];
  const exts = win ? ['.exe', '.cmd', '.bat'] : [''];
  for (const d of dirs) {
    for (const e of exts) {
      try {
        if (fs.statSync(path.join(d, cmd + e)).isFile()) return d;
      } catch {
        // not here
      }
    }
  }
  return null;
}

/** Runs a program and returns { code, out } (stdout + stderr). Never throws. */
export function runCmd(cmd, args, { timeout = 30000, env = process.env, verified = false } = {}) {
  return new Promise((resolve) => {
    const [file, fileArgs, extra] = verified
      ? [cmd, args, { shell: false }]
      : launch(which(cmd, env) || cmd, args);
    try {
      execFile(file, fileArgs, { timeout, windowsHide: true, env, encoding: 'utf8', maxBuffer: 4 << 20, ...extra }, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') return resolve({ code: 1, out: '' });
        resolve({ code: err?.code || 0, out: `${stdout || ''}${stderr || ''}`.trim() });
      });
    } catch {
      resolve({ code: 1, out: '' });
    }
  });
}

const firstLine = (s) => String(s || '').split(/\r?\n/).find((l) => l.trim()) || '';

/**
 * The AI apps and how to tell whether each is signed in.
 * signedIn returns true / false / null (null = couldn't tell).
 */
export const APPS = [
  {
    key: 'claude', name: 'Claude Code', cmd: 'claude', signin: 'claude auth login', apiKeyEnv: 'ANTHROPIC_API_KEY',
    async signedIn(run) {
      const s = await checkCliSignIn('claude', run);
      return s.kind === 'subscription' ? true : s.kind === 'unknown' ? null : false;
    },
  },
  {
    key: 'codex', name: 'OpenAI Codex', cmd: 'codex', signin: 'codex login', apiKeyEnv: 'OPENAI_API_KEY',
    async signedIn(run) {
      const s = await checkCliSignIn('codex', run);
      return s.kind === 'subscription' ? true : s.kind === 'unknown' ? null : false;
    },
  },
  {
    key: 'grok', name: 'Grok Build', cmd: 'grok', signin: 'grok login', apiKeyEnv: 'XAI_API_KEY',
    async signedIn(run) {
      const s = await checkCliSignIn('grok', run);
      return s.kind === 'subscription' ? true : s.kind === 'unknown' ? null : false;
    },
  },
  {
    key: 'antigravity', name: 'Google Antigravity', cmd: 'agy', signin: 'agy   (then follow the sign-in prompt)', apiKeyEnv: 'GEMINI_API_KEY',
    async signedIn(run) {
      const s = await checkCliSignIn('antigravity', run);
      return s.kind === 'subscription' ? true : s.kind === 'unknown' ? null : false;
    },
  },
  {
    key: 'muse', name: 'Meta Muse Code', cmd: 'muse', signin: 'muse login', apiKeyEnv: 'META_API_KEY',
    async signedIn(run) {
      const s = await checkCliSignIn('muse', run);
      return s.kind === 'subscription' ? true : s.kind === 'unknown' ? null : false;
    },
  },
];

const PLUGINS = ['codex@openai-codex', 'grok-build@xai-grok-build', 'second-opinion@trailofbits', 'conductor@conductor'];
const MARKER = 'agent-hub:start';

function leftOutByChoice(env = process.env) {
  return offNames({ env });
}

/** A "to do" line from an error: first line explains, the rest (commands) is what to run. */
function fromError(group, label, e, fallback) {
  const lines = explain(e).split('\n').map((l) => l.trim()).filter(Boolean);
  const cmds = lines.slice(1).filter((l) => !/^\(/.test(l)).map((l) => l.replace(/^Run:\s*/i, ''));
  return fix(group, label, lines[0].replace(/\s*Run:?$/i, ''), cmds.length ? cmds.join('   then   ') : fallback);
}

const ok = (group, label, detail = '') => ({ group, status: 'ok', label, detail });
const fix = (group, label, detail, todo) => ({ group, status: 'fix', label, detail, fix: todo });
const info = (group, label, detail = '', todo) => ({ group, status: 'info', label, detail, fix: todo });

/**
 * Checks this computer (and the current folder) and says what's ready and what to do.
 * deps lets tests replace the outside world.
 */
export async function runDoctor({
  run = runCmd,
  has,
  env = process.env,
  home = os.homedir(),
  cwd = process.cwd(),
  pingHub = null, // async () => projectId ; throws on failure
  invalidAgentOrder = null,
  project = path.basename(cwd),
  offPath = (cmd) => findOffPath(cmd, { home, env }),
  platform = process.platform,
  config,
  uid = typeof process.getuid === 'function' ? process.getuid() : null,
  modelConfig = null, // async () => the config with shared settings (models.perAi); GH-352
  verifyJobRunner = resolveProbe,
  jobAccountReady = (cfg) => !runAsBlock(cfg), // jobs.runAs is set up (AH-0241)
} = {}) {
  const simulated = run !== runCmd && has;
  has ??= (cmd) => Boolean(which(cmd, env, platform));
  const leftOut = leftOutByChoice(env);
  const resolvedConfig = config === undefined ? (readConfig() || {}) : (config || {});
  const modelCfg = modelConfig ? Promise.resolve().then(modelConfig).catch(() => resolvedConfig) : Promise.resolve(resolvedConfig);
  const ciCloud = detectCiOrCloud(env);
  // AH-0266: with jobs.runAs set, AI jobs run as that account, so your own AIs' sign-ins don't decide
  // anything: those are checked as that account (the Server group), not here.
  let jobsAs = '';
  try {
    jobsAs = runAsSetting(resolvedConfig);
  } catch {
    // reported in the Jobs group
  }
  // A new Doctor invocation refreshes status after sign-in, sharing the check
  // between its Apps and Headless sections.
  const verified = new Map();
  const descriptor = (agent) => {
    if (!verified.has(agent)) {
      const cmd = VENDOR_COMMAND[agent];
      verified.set(agent, simulated
        ? (has(cmd) ? { ok: true, executable: cmd, prefixArgs: [] } : { ok: false, reason: 'not installed' })
        : resolveRunner(agent, { env, config: resolvedConfig, home, platform, cwd }));
    }
    return verified.get(agent);
  };
  const runVendor = (cmd, args, options = {}) => {
    const agent = RUNNER_ORDER.find((key) => VENDOR_COMMAND[key] === cmd);
    const candidate = descriptor(agent);
    if (vendorPolicyBlock(agent, env) || !candidate.ok) return { code: 1, out: '' };
    const invocation = vendorInvocation(agent, candidate, args, env, { platform });
    return run(invocation.executable, invocation.args, { ...options, ...invocation.options, verified: true });
  };
  const checkSignIn = createSignInCheck(runVendor, { env });
  const getSignIn = (app) => checkSignIn(app.key);
  const jobs = [];
  for (const { path: diagPath, message, fix: diagFix } of listConfigSettings(resolvedConfig).diagnostics) {
    jobs.push({ group: 'Jobs', status: 'fix', label: diagPath, detail: message, fix: diagFix });
  }

  // ---- Hub ----
  jobs.push((async () => ok('Hub', 'Version', hubVersion().text.replace(/^hub /, '')))());
  jobs.push((async () => {
    const G = 'Hub';
    let plan;
    try { plan = connectionPlan(); } catch (e) { return fromError(G, 'Database', e, 'hub init <your-firebase-project-id>'); }
    if (plan.mode === 'google-login') {
      try { checkGoogleLogin(plan.projectId); } catch (e) { return fromError(G, 'Database', e, 'gcloud auth application-default login'); }
    }
    if (!pingHub) return ok(G, 'Database', `set up for Firebase project ${plan.projectId}`);
    try {
      await pingHub();
      return ok(G, 'Database', `connected (Firebase project ${plan.projectId}${plan.mode === 'google-login' ? ', your Google sign-in' : plan.mode === 'key' ? ', key file' : ''})`);
    } catch (e) {
      return fromError(G, 'Database', e, 'hub init');
    }
  })());
  if (invalidAgentOrder) jobs.push((async () => {
    try {
      const invalid = await invalidAgentOrder();
      return invalid.length
        ? fix('Hub', 'Agent order', `no runner for ${invalid.join(', ')}`, 'hub agents order claude codex antigravity grok muse')
        : ok('Hub', 'Agent order', 'all saved names have runners');
    } catch (e) {
      return fromError('Hub', 'Agent order', e, 'hub agents order');
    }
  })());
  jobs.push((async () => {
    const G = 'Hub';
    if (!has('gh')) return fix(G, 'GitHub', 'the GitHub CLI (gh) is not installed', 'run the Agent Hub installer again');
    const r = await run('gh', ['auth', 'status']);
    return r.code === 0
      ? ok(G, 'GitHub', 'signed in (the AIs can push your work)')
      : fix(G, 'GitHub', 'not signed in (the AIs can\'t push your work)', 'gh auth login --web   then   gh auth setup-git');
  })());
  jobs.push((async () => {
    const G = 'Hub';
    if (!has('cloudflare')) {
      return leftOut.includes('cf')
        ? info(G, 'Cloudflare (cf)', 'left out (your choice)')
        : fix(G, 'Cloudflare (cf)', 'not installed', 'run the Agent Hub installer again');
    }
    // "cf auth whoami" succeeds either way; its JSON says whether you're signed in.
    const r = await run('cloudflare', ['auth', 'whoami']);
    let signedIn = null;
    try { signedIn = JSON.parse(r.out.slice(r.out.indexOf('{'))).authenticated === true; } catch { /* unclear */ }
    if (signedIn === true) return ok(G, 'Cloudflare (cf)', 'signed in');
    if (env.CLOUDFLARE_API_TOKEN) return ok(G, 'Cloudflare (cf)', 'uses an API token (CLOUDFLARE_API_TOKEN)');
    if (signedIn === false) return fix(G, 'Cloudflare (cf)', 'not signed in', 'cf auth login');
    return info(G, 'Cloudflare (cf)', 'couldn\'t check the sign-in; if needed, run:', 'cf auth login');
  })());
  jobs.push((async () => {
    const G = 'Hub';
    if (!has('git')) return fix(G, 'Git', 'not installed', 'run the Agent Hub installer again');
    const [n, e] = await Promise.all([run('git', ['config', '--global', 'user.name']), run('git', ['config', '--global', 'user.email'])]);
    if (n.out && e.out) return ok(G, 'Git', `saves work as ${firstLine(n.out)} <${firstLine(e.out)}>`);
    return fix(G, 'Git', 'doesn\'t know your name/email yet, so it can\'t save work', 'git config --global user.name "Your Name"   and   git config --global user.email "you@example.com"');
  })());

  {
    let online = null;
    try { online = (await import('./config.js')).readConfig()?.onlineUrl || null; } catch { /* none */ }
    if (online) {
      jobs.push((async () => {
        try {
          const r = await fetch(`${online}/health`, { signal: AbortSignal.timeout(15000) });
          const h = r.ok ? await r.json() : null;
          if (h?.ok) {
            const mine = hubVersion().version;
            return h.version === mine ? ok('Hub', 'Online hub', `running at ${online}/mcp`) : fix('Hub', 'Online hub', `running hub ${h.version}; this computer has ${mine}`, 'hub online update');
          }
          return fix('Hub', 'Online hub', `not answering at ${online}`, 'hub online status');
        } catch {
          return fix('Hub', 'Online hub', `not answering at ${online}`, 'hub online status');
        }
      })());
    }
  }

  // ---- AI apps ----
  for (const app of APPS) {
    jobs.push((async () => {
      const G = 'AI apps';
      if (jobsAs) {
        return info(G, app.name, `${has(app.cmd) ? 'your own copy' : 'not installed for you'}; AI jobs run as ${jobsAs}, so its sign-in there is checked under Server`);
      }
      const candidate = descriptor(app.key);
      if (!candidate.ok) {
        if (candidate.reason !== 'not installed') return fix(G, app.name, candidate.reason,
          'Use the vendor installer or set agents.<agent>.installRoots to an array of dedicated local installation directories.');
        if (leftOut.includes(app.key)) return info(G, app.name, 'left out (your choice)');
        const dir = offPath(app.cmd);
        if (dir) {
          return fix(G, app.name, `installed in ${dir}, but this window can't find the "${app.cmd}" command`,
            process.platform === 'win32'
              ? 'close this window and open a new one; if it still happens, run the Agent Hub installer again (it adds the folder to your PATH)'
              : `open a new terminal; if it still happens, run the Agent Hub installer again, or add this line to ~/.bashrc:  export PATH="${dir}:$PATH"`);
        }
        return fix(G, app.name, 'not installed', 'run the Agent Hub installer again');
      }
      const apiKeys = apiKeyVarsSet(app.key, env);
      const skipProbe = apiKeys.length > 0 || ciCloud.length > 0;
      const [v, status] = await Promise.all([
        skipProbe ? Promise.resolve({ code: 1, out: '' }) : runVendor(app.cmd, ['--version'], { timeout: 15000 }),
        skipProbe ? Promise.resolve(null) : getSignIn(app),
      ]);
      const ver = v.code === 0 && /^(?:(?:codex-cli|claude|agy|grok|muse) )?(v?\d+\.\d+\.\d+(?:-(?:(?:alpha|beta|rc|dev|preview|nightly)[.-]?\d{0,8}|r\d{1,8}(?:\.\d{1,4})?))?)(?: \(Claude Code\))?$/i.exec(v.out.trim())?.[1];
      const label = ver ? app.name + ' ' + ver : app.name;
      if (apiKeys.length) {
        return fix(G, label, `API key env var set (${apiKeys.join(', ')}); subscription sign-in only`, `unset ${apiKeys.join(' ')} and run: ${app.signin}`);
      }
      if (ciCloud.length) {
        return info(G, label, `sign-in check skipped in CI or cloud (${ciCloud.join(', ')})`);
      }
      if (status.kind === 'api-key') {
        return fix(G, label, 'signed in with an API key instead of a subscription login', app.signin);
      }
      if (status.kind === 'subscription' || status.signedIn === true) return ok(G, label, 'signed in');
      if (status.kind === 'signed-out') return fix(G, label, 'not signed in', app.signin);
      return info(G, label, 'couldn\'t check the sign-in; if it asks you to sign in, run:', app.signin);
    })());
  }

  // ---- Headless sign-in ----
  {
    const G = 'Headless sign-in';
    jobs.push((async () => (ciCloud.length
      ? fix(G, 'Environment', `running in CI or cloud (${ciCloud.join(', ')}); subscription sign-ins are not allowed in CI or the cloud`, 'run Agent Hub locally on your own computer with your own subscription sign-in')
      : ok(G, 'Environment', 'local machine (not CI or cloud)')))());

    const appByKey = new Map(APPS.map((a) => [a.key, a]));
    for (const key of RUNNER_ORDER) {
      const app = appByKey.get(key);
      jobs.push((async () => {
        const label = `${app.name} (${app.key})`;
        const unattended = isUnattendedAllowed(app.key, resolvedConfig);
        if (jobsAs) {
          return unattended
            ? info(G, label, `jobs run as ${jobsAs}: its sign-in is checked under Server`)
            : info(G, label, `jobs run as ${jobsAs}; hub may start it unattended: no (dispatch skips ${app.key})`, `hub agents unattended ${app.key} on`);
        }
        const configured = runnerConfigBlock(app.key, { env, config: resolvedConfig, home, platform });
        const verdict = (reason = null) => `hub may start unattended: ${reason ? `no (${reason})` : unattended ? 'yes' : 'no'}`;
        const apiKeys = apiKeyVarsSet(app.key, env);
        const copied = checkCopiedAuth(app.key, { home, env, platform, uid });
        const problems = [];
        const todos = [];

        if (apiKeys.length) {
          problems.push(`API key env var set (${apiKeys.join(', ')}); dispatch refuses to start ${app.key} jobs`);
          todos.push(`unset ${apiKeys.join(' ')} and sign in with: ${app.signin}`);
        }
        if (copied.length) {
          problems.push(`unsafe auth storage (${copied.map((c) => `${c.file}: ${c.reason}`).join('; ')})`);
          todos.push(`use local auth storage and sign in separately on this computer: ${app.signin}`);
        }

        const candidate = descriptor(app.key);
        if (!candidate.ok) {
          if (candidate.reason !== 'not installed') {
            return fix(G, label, [...problems, verdict(configured || candidate.reason)].join('; '),
              [...todos, 'Use the vendor installer or check agents.<agent>.installRoots.'].join('; '));
          }
          const base = leftOut.includes(app.key) ? 'left out (your choice)' : 'not installed';
          if (problems.length) return fix(G, label, [base, ...problems, verdict(configured || 'not installed')].join('; '), todos.join('; '));
          return info(G, label, `${base}; ${verdict(configured || 'not installed')}`);
        }

        if (apiKeys.length || ciCloud.length) {
          const skipped = apiKeys.length
            ? 'sign-in probe skipped while API key env var is set'
            : `sign-in probe skipped in CI or cloud (${ciCloud.join(', ')})`;
          const switchText = verdict(configured);
          if (problems.length) return fix(G, label, [...problems, skipped, switchText].join('; '), todos.join('; '));
          return info(G, label, `${skipped}; ${switchText}`);
        }

        const status = await getSignIn(app);
        let signInText;
        if (status.kind === 'api-key') {
          signInText = 'signed in with an API key (subscription sign-in required)';
          problems.push(signInText);
          todos.push(`sign out of API-key auth and run: ${app.signin}`);
        } else if (status.kind === 'signed-out') {
          signInText = 'not signed in';
          problems.push(signInText);
          todos.push(app.signin);
        } else if (status.kind === 'subscription') {
          signInText = 'signed in (subscription)';
        } else {
          signInText = "couldn't confirm subscription sign-in";
          problems.push(signInText);
          todos.push(app.signin);
        }

        if (app.key === 'grok' && status.kind === 'subscription') {
          // GH-352: every Grok model a hub job may use (models.perAi, else agents.grok.model).
          const modelProblem = grokModelsProblem(await modelCfg, status.models);
          if (modelProblem) {
            problems.push(modelProblem);
            todos.push('choose a grok-* model listed by `grok models`: hub model set grok <model> (or agents.grok.model in ~/.agent-hub/config.json)');
          }
        }
        const switchText = verdict(configured || signInBlock(status) || (problems.find((p) => p.startsWith('Grok model')) ?? null));
        if (problems.length) {
          const parts = status.kind === 'subscription' ? [signInText, ...problems, switchText] : [...problems, switchText];
          return fix(G, label, parts.join('; '), todos.join('; '));
        }
        if (!unattended) {
          return info(G, label, `${signInText}; ${switchText} (dispatch skips ${app.key})`, `hub agents unattended ${app.key} on`);
        }
        return ok(G, label, `${signInText}; ${switchText}`);
      })());
    }
  }

  // ---- Set-up of the tools ----
  jobs.push((async () => {
    const G = 'Setup';
    const files = globalInstructionFiles({ home, env });
    const have = files.filter((f) => { try { return fs.readFileSync(f.file, 'utf8').includes(MARKER); } catch { return false; } });
    return have.length === files.length
      ? ok(G, 'Hub rules in every folder', `${have.length} of ${files.length} tools`)
      : fix(G, 'Hub rules in every folder', `${have.length} of ${files.length} tools`, 'hub setup-agents');
  })());
  if (has('claude')) {
    jobs.push((async () => {
      const G = 'Setup';
      const f = path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { /* none yet */ }
      const r = installClaudeHooks(text);
      if (r.result === 'unchanged') return ok(G, 'Claude Code hooks', 'project memory at start, reminder before stopping');
      if (r.result === 'manual') return fix(G, 'Claude Code hooks', `${f} isn't valid JSON`, 'fix that file, then run hub setup-agents');
      return fix(G, 'Claude Code hooks', 'not installed', 'hub setup-agents');
    })());
  }
  jobs.push((async () => {
    const G = 'Setup';
    // Where each tool saves its MCP servers (null: not known for certain, so not checked).
    const claudeDir = env.CLAUDE_CONFIG_DIR;
    const where = {
      claude: claudeDir ? path.join(claudeDir, '.claude.json') : path.join(home, '.claude.json'),
      codex: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
      agy: path.join(home, '.gemini', 'config', 'mcp_config.json'),
      grok: path.join(home, '.grok', 'config.toml'),
      muse: null,
    };
    const have = [];
    const missing = [];
    for (const c of MCP_CLIENTS) {
      if (!has(c.cmd) || !where[c.cmd]) continue;
      let text = null;
      try { text = fs.readFileSync(where[c.cmd], 'utf8'); } catch { /* none */ }
      if (text && text.includes('agent-hub')) have.push(c.tool);
      else if (text !== null || ['claude', 'codex'].includes(c.cmd)) missing.push(c.tool);
    }
    const desktopFiles = claudeDesktopConfigFiles({ home, env });
    if (desktopFiles.length) {
      const any = desktopFiles.some((f) => { try { return fs.readFileSync(f, 'utf8').includes('agent-hub'); } catch { return false; } });
      (any ? have : missing).push('Claude Desktop');
    }
    const skills = skillFiles({ home, env }).filter((f) => fs.existsSync(f.file)).length;
    if (!have.length && !missing.length) return info(G, 'Hub tools (MCP) and skill', 'no AI tools found to check');
    if (missing.length || skills < skillFiles({ home, env }).length) {
      return fix(G, 'Hub tools (MCP) and skill', `${missing.length ? `not added to: ${missing.join(', ')}` : 'skill missing'}`, 'hub setup-agents');
    }
    return ok(G, 'Hub tools (MCP) and skill', `in ${have.join(', ')}`);
  })());
  if (descriptor('muse').ok && !vendorPolicyBlock('muse', env) && platform === 'win32') {
    jobs.push((async () => {
      const G = 'Setup';
      // Muse runs commands in a Windows sandbox that needs a one-time setup as administrator.
      const r = await runVendor('muse', ['sandbox', 'windows', 'check'], { timeout: 20000 });
      if (/status=ready/.test(r.out)) return ok(G, 'Muse command sandbox', 'ready');
      if (leftOut.includes('muse')) return info(G, 'Muse command sandbox', 'left out (your choice)');
      return fix(G, 'Muse command sandbox', 'not set up, so Muse can\'t run commands (git, tests)', 'in PowerShell opened as administrator:  muse sandbox windows setup');
    })());
  }
  if (has('codex')) {
    jobs.push((async () => {
      const G = 'Setup';
      const f = path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch { /* none yet */ }
      return enableCodexNetwork(text).result === 'unchanged'
        ? ok(G, 'Codex internet access', 'on (Codex can reach the hub)')
        : fix(G, 'Codex internet access', 'off (Codex can\'t reach the hub)', 'hub setup-agents');
    })());
    jobs.push((async () => {
      const G = 'Setup';
      const codexHome = env.CODEX_HOME || path.join(home, '.codex');
      const newest = newestCodexModel(readCodexModelCaches(codexHome));
      if (!newest) return info(G, 'Codex model', 'Codex hasn\'t listed its models yet (run Codex once)');
      let text = '';
      try { text = fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8'); } catch { /* none yet */ }
      const r = setCodexModel(text, newest);
      if (r.result === 'unchanged') return ok(G, 'Codex model', `${r.from} (newest Sol/Astra)`);
      if (r.result === 'kept') return info(G, 'Codex model', `${r.from} (your choice; the newest Sol/Astra is ${newest})`);
      return fix(G, 'Codex model', `${r.from || 'not set'}; the newest Sol/Astra is ${newest}`, 'hub setup-agents');
    })());
  }
  if (descriptor('claude').ok && !vendorPolicyBlock('claude', env)) {
    jobs.push((async () => {
      const G = 'Setup';
      const r = await runVendor('claude', ['plugin', 'list', '--json']);
      let ids = [];
      try { ids = JSON.parse(r.out).map((p) => p.id); } catch { /* unknown */ }
      const missing = PLUGINS.filter((p) => !ids.includes(p));
      if (!missing.length) return ok(G, 'Claude Code review plugins', PLUGINS.map((p) => p.split('@')[0]).join(', '));
      if (leftOut.includes('claude-plugins')) return info(G, 'Claude Code review plugins', 'left out (your choice)');
      return fix(G, 'Claude Code review plugins', `missing: ${missing.map((p) => p.split('@')[0]).join(', ')}`, 'run the Agent Hub installer again');
    })());
    if (!leftOut.includes('muse-plugin')) {
      // optional (off by default); checked only once you've turned it on
      jobs.push((async () => {
        const G = 'Setup';
        const r = await runVendor('claude', ['plugin', 'list', '--json']);
        let ids = [];
        try { ids = JSON.parse(r.out).map((p) => p.id); } catch { /* unknown */ }
        return ids.includes('muse@meta-muse-code')
          ? ok(G, 'Muse Code plugin (community)', 'installed: /muse:review, /muse:delegate')
          : fix(G, 'Muse Code plugin (community)', 'turned on, but not installed yet', 'run the Agent Hub installer again');
      })());
    }
  }
  if (descriptor('antigravity').ok && !vendorPolicyBlock('antigravity', env)) {
    jobs.push((async () => {
      const G = 'Setup';
      const r = await runVendor('agy', ['plugin', 'list']);
      if (/conductor/i.test(r.out)) return ok(G, 'Antigravity plugins', 'conductor');
      if (leftOut.includes('agy-plugins')) return info(G, 'Antigravity plugins', 'left out (your choice)');
      return fix(G, 'Antigravity plugins', 'Conductor is missing', 'run the Agent Hub installer again');
    })());
  }

  // ---- This folder ----
  jobs.push((async () => {
    const G = `This folder (${project})`;
    const hasRules = ['AGENTS.md', 'CLAUDE.md'].some((f) => { try { return fs.readFileSync(path.join(cwd, f), 'utf8').includes(MARKER); } catch { return false; } });
    return hasRules
      ? ok(G, 'Hub project', 'set up (AGENTS.md / CLAUDE.md have the hub rules)')
      : info(G, 'Hub project', 'not set up here; to use tasks and handoffs in this folder, run:', 'hub setup-project');
  })());
  jobs.push((async () => {
    const G = `This folder (${project})`;
    if (!has('git')) return info(G, 'Git repository', 'git is not installed');
    // Read from the repository's files, never by running git there (AH-0266).
    if (!findTop(cwd)) return info(G, 'Git repository', 'not a git repository, so the AIs can\'t pass code to each other through GitHub here');
    const remote = { out: readOriginUrl(cwd) || '' };
    if (!remote.out) return info(G, 'Git repository', 'yes, but not linked to GitHub (no "origin"), so other computers won\'t get the work');
    return ok(G, 'Git repository', `linked to ${firstLine(remote.out).replace(/^https?:\/\/(www\.)?github\.com\//, 'GitHub: ').replace(/\.git$/, '')}`);
  })());

  // GH-352: each model chosen for hub jobs is in the tool's own model list on this computer, read
  // the way jobs run: as the AI account through the job wrapper when jobs.runAs is set (AH-0241).
  const listAs = jobsAs && jobAccountReady(resolvedConfig) ? jobsAs : '';
  for (const [agent, list] of Object.entries(MODEL_LISTS)) {
    const app = APPS.find((a) => a.key === agent);
    if (!app || ciCloud.length || (!jobsAs && !has(app.cmd))) continue;
    jobs.push((async () => {
      const chosen = chosenModels(agent, await modelCfg);
      if (!chosen.length) return null;
      const label = `${app.name} models for hub jobs`;
      if (jobsAs && !listAs) return info('Setup', label, `${chosen.join(', ')}; AI jobs run as ${jobsAs}, which isn't ready yet, so its model list is checked once it is`);
      const [, ...programArgs] = list.command;
      const candidate = listAs ? verifyJobRunner(agent, { env, config: resolvedConfig }) : descriptor(agent);
      if (vendorPolicyBlock(agent, env) || !candidate.ok) return info('Setup', label, 'model probe skipped by runner checks');
      const invocation = probeInvocation(agent, candidate, programArgs, { env, config: resolvedConfig, timeoutMs: 30000 });
      const where = listAs ? `for ${listAs}` : 'on this computer';
      let models = null;
      try { models = list.parse(String((await run(invocation.executable, invocation.args, { timeout: 35000, ...invocation.options, verified: true }))?.out || '')); } catch { /* unknown */ }
      if (!models) return info('Setup', label, `${chosen.join(', ')}; couldn't read the tool's model list ${where} (${list.command.join(' ')})`);
      const missing = chosen.filter((m) => !models.includes(m));
      return missing.length
        ? fix('Setup', label, `${missing.join(', ')} not in ${list.command.join(' ')} ${where}, so those jobs would fail`, `choose one it lists: hub model set ${agent} <model> [--step <step>]`)
        : ok('Setup', label, `${chosen.join(', ')}${listAs ? ` (checked ${where})` : ''}`);
    })());
  }

  const checks = (await Promise.all(jobs)).filter(Boolean);
  const { settings, errors } = usageWindowSettings(resolvedConfig);
  checks.push(...Object.entries(settings).map(([agent, entry]) => ({
    ...info(USAGE_WINDOWS_LABEL, agent, formatUsageWindows(entry)), usageWindows: entry,
  })));
  checks.push(...errors.map((error) => fix(USAGE_WINDOWS_LABEL, 'Local configuration', error, 'Edit usageWindows in the local Hub config.json')));
  return checks;
}

/** Report handles in open task notes and handoffs without printing the note text. */
export async function taskMentionCheck(tasks, events) {
  const items = [];
  for (const task of tasks) {
    const notes = [task.details, task.lastHandoff?.summary, task.lastHandoff?.next];
    for (const event of await events(task.id)) notes.push(event.note);
    const handles = [...new Set(notes.flatMap(githubHandles).map((handle) => `@${handle.toLowerCase()}`))];
    if (handles.length) items.push({ task: task.id, handles });
  }
  if (!items.length) return null;
  const shown = items.slice(0, 20).map(({ task, handles }) => `${task} (${handles.join(', ')})`);
  if (items.length > shown.length) shown.push(`and ${items.length - shown.length} more (hub doctor --json lists all)`);
  return {
    group: 'Task notes', status: 'warn', label: 'GitHub @-mentions', items,
    detail: `@handles in ${shown.join(', ')}. Mirrored notes can notify only handles allowed by github.mentionAllowlist.`,
  };
}

/** Plain-text report. */
export function formatDoctor(checks) {
  const out = ['Agent Hub doctor', '================'];
  let group = null;
  for (const c of checks) {
    if (c.group !== group) { group = c.group; out.push('', c.group); }
    const tag = c.status === 'ok' ? '[ok] ' : c.status === 'fix' ? '[fix]' : c.status === 'warn' ? '[warn]' : '[--] ';
    out.push(`  ${tag} ${c.label}${c.detail ? `: ${c.detail}` : ''}`);
    if (c.fix) out.push(`         -> ${c.fix}`);
  }
  const fixes = checks.filter((c) => c.status === 'fix').length;
  out.push('');
  out.push(fixes
    ? `${fixes} thing${fixes === 1 ? '' : 's'} to do (the -> lines). Guides: hub help signin, hub help project`
    : 'Everything is ready. Guides: hub help signin, hub help project');
  return out.join('\n');
}
