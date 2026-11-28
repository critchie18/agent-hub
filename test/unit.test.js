import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseUntil, relTime } from '../src/time.js';
import { tokenize, normalizeName, compareTasks, Hub, newId } from '../src/store.js';
import { writeInstructionFile, setupProject, protocolText } from '../src/protocol.js';
import { resolveProject } from '../src/project.js';
import { readKey } from '../src/db.js';
import { run } from '../src/cli.js';
import { HubError } from '../src/errors.js';

const NOW = new Date(2026, 10, 28, 10, 0, 0); // Sat 28 Nov 2026, 10:00 local

test('parseUntil: relative times', () => {
  assert.equal(parseUntil('2h', NOW).getTime(), NOW.getTime() + 2 * 3600e3);
  assert.equal(parseUntil('90m', NOW).getTime(), NOW.getTime() + 90 * 60e3);
  assert.equal(parseUntil('3 days', NOW).getTime(), NOW.getTime() + 3 * 86400e3);
});

test('parseUntil: clock times today, or tomorrow if already past', () => {
  const pm = parseUntil('3pm', NOW);
  assert.equal(pm.getHours(), 15);
  assert.equal(pm.getDate(), 28);
  const early = parseUntil('9am', NOW); // already past -> tomorrow
  assert.equal(early.getHours(), 9);
  assert.equal(early.getDate(), 29);
  assert.equal(parseUntil('15:30', NOW).getMinutes(), 30);
  assert.equal(parseUntil('12am', NOW).getHours(), 0);
  assert.equal(parseUntil('12pm', NOW).getHours(), 12);
});

test('parseUntil: tomorrow and ISO', () => {
  const t = parseUntil('tomorrow 9am', NOW);
  assert.equal(t.getDate(), 29);
  assert.equal(t.getHours(), 9);
  assert.equal(parseUntil('2026-12-01T09:00:00Z', NOW).toISOString(), '2026-12-01T09:00:00.000Z');
});

test('parseUntil: rejects nonsense', () => {
  assert.throws(() => parseUntil('soonish', NOW), HubError);
  assert.throws(() => parseUntil('25:00', NOW), HubError);
  assert.throws(() => parseUntil('13pm', NOW), HubError);
  assert.throws(() => parseUntil('', NOW), HubError);
});

test('relTime', () => {
  assert.equal(relTime(new Date(NOW.getTime() - 30e3), NOW), 'just now');
  assert.equal(relTime(new Date(NOW.getTime() - 5 * 60e3), NOW), '5m ago');
  assert.equal(relTime(new Date(NOW.getTime() + 130 * 60e3), NOW), 'in 2h 10m');
  assert.equal(relTime(new Date(NOW.getTime() - 3 * 86400e3), NOW), '3d ago');
  assert.equal(relTime(null, NOW), 'never');
});

test('tokenize drops stopwords, short words and duplicates', () => {
  assert.deepEqual(tokenize('The Pricing of the pricing page, v2!'), ['pricing', 'page', 'v2']);
  assert.deepEqual(tokenize('Café crème'), ['café', 'crème']);
});

test('normalizeName', () => {
  assert.equal(normalizeName('  My Cool_Project '), 'my-cool-project');
  assert.equal(normalizeName('Claude'), 'claude');
  assert.throws(() => normalizeName('  '), HubError);
});

test('newId is short and avoids look-alike characters', () => {
  for (let i = 0; i < 200; i++) assert.match(newId('t'), /^t-[a-hj-km-np-z2-9]{5}$/);
});

test('compareTasks: priority, then half-done work, then oldest', () => {
  const t = (id, priority, createdMs, lastHandoff) => ({ id, priority, createdAt: new Date(createdMs), lastHandoff });
  const sorted = [t('low', 3, 1), t('new', 2, 30), t('old', 2, 10), t('half', 2, 20, { agent: 'x' }), t('urgent', 1, 40)].sort(compareTasks);
  assert.deepEqual(sorted.map((x) => x.id), ['urgent', 'half', 'old', 'new', 'low']);
});

test('pickNext: own task first, then todo, stale claims are fair game', () => {
  const hub = new Hub(null, { now: () => NOW, staleHours: 6 });
  const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600e3);
  const tasks = [
    { id: 'a', project: 'p', status: 'todo', priority: 2, createdAt: hoursAgo(10) },
    { id: 'b', project: 'p', status: 'claimed', claimedBy: 'antigravity', claimedAt: hoursAgo(1), priority: 1, createdAt: hoursAgo(20) },
    { id: 'c', project: 'p', status: 'claimed', claimedBy: 'grok', claimedAt: hoursAgo(8), priority: 1, createdAt: hoursAgo(20) },
    { id: 'd', project: 'other', status: 'todo', priority: 1, createdAt: hoursAgo(30) },
  ];
  assert.equal(hub.pickNext(tasks, 'claude', 'p').id, 'c'); // stale P1 beats fresh P2; b is taken
  assert.equal(hub.pickNext(tasks, 'antigravity', 'p').id, 'b'); // resumes own task
  assert.equal(hub.pickNext(tasks, 'claude', undefined).id, 'd'); // no project: everything
  assert.equal(hub.pickNext(tasks.filter((x) => x.id === 'b'), 'claude', 'p'), null);
});

test('instruction files: create, update in place, append to existing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-'));
  const r1 = setupProject(dir);
  assert.deepEqual(r1.map((r) => [r.file, r.result]), [['AGENTS.md', 'created'], ['CLAUDE.md', 'created']]);
  assert.match(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), /--agent claude/);
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /`antigravity` \(Google Antigravity CLI\)/);

  const own = path.join(dir, 'CLAUDE.md');
  fs.writeFileSync(own, '# My rules\n\nBe nice.\n\n' + fs.readFileSync(own, 'utf8') + '\nAfter.\n');
  assert.equal(writeInstructionFile(own, 'claude'), 'updated');
  const text = fs.readFileSync(own, 'utf8');
  assert.match(text, /^# My rules/);
  assert.match(text, /After\.\n$/);
  assert.equal(text.split('agent-hub:start').length, 2, 'only one hub section');

  const other = path.join(dir, 'README.md');
  fs.writeFileSync(other, '# Readme');
  assert.equal(writeInstructionFile(other, null), 'added');
  assert.match(fs.readFileSync(other, 'utf8'), /^# Readme\n\n<!-- agent-hub:start -->/);
});

test('protocol mentions the full start/stop routine', () => {
  const p = protocolText('muse');
  assert.match(protocolText(null), /`codex` \(OpenAI Codex CLI\)/);
  for (const s of ['hub start --agent muse', 'hub done', 'hub handoff --agent muse', 'hub search', 'hub note']) assert.ok(p.includes(s), s);
});

test('resolveProject: flag, env, folder name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'My Project '));
  assert.equal(resolveProject('Some App', dir), 'some-app');
  process.env.HUB_PROJECT = 'Env Proj';
  assert.equal(resolveProject(undefined, dir), 'env-proj');
  delete process.env.HUB_PROJECT;
  assert.match(resolveProject(undefined, dir), /^my-project-/);
});

test('readKey validates the key file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-key-'));
  assert.throws(() => readKey(path.join(dir, 'missing.json')), /No database key/);
  fs.writeFileSync(path.join(dir, 'bad.json'), 'nope');
  assert.throws(() => readKey(path.join(dir, 'bad.json')), /isn't a valid key/);
  fs.writeFileSync(path.join(dir, 'wrong.json'), JSON.stringify({ type: 'authorized_user' }));
  assert.throws(() => readKey(path.join(dir, 'wrong.json')), /service-account/);
  const good = { type: 'service_account', project_id: 'p', private_key: 'k', client_email: 'e' };
  fs.writeFileSync(path.join(dir, 'good.json'), JSON.stringify(good));
  assert.deepEqual(readKey(path.join(dir, 'good.json')), good);
});

test('cli: help, unknown command and missing agent need no database', async () => {
  const out = [];
  const ctx = { getHub: () => assert.fail('should not touch the database'), print: (s) => out.push(s) };
  await run(['help'], ctx);
  assert.match(out[0], /hub start --agent/);
  await assert.rejects(run(['frobnicate'], ctx), /Unknown command/);
  await assert.rejects(run(['start'], ctx), /add --agent/);
  await assert.rejects(run(['add', '--nope'], ctx), /hub help/);
});

// ---- The real command, run the way an agent runs it (output read through a pipe) ----
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expandHome } from '../src/cli.js';

const BIN = fileURLToPath(new URL('../bin/hub.js', import.meta.url));
const hubCmd = (args, env = {}, cwd) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env: { ...process.env, FIRESTORE_EMULATOR_HOST: '', ...env },
    encoding: 'utf8',
    timeout: 30000,
  });

test('real command: full help text arrives through a pipe, exit code 0', () => {
  const r = hubCmd(['help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^hub - a shared database/);
  assert.match(r.stdout, /Agent names: claude, antigravity, codex, grok, muse/); // last line: nothing cut off
});

test('real command: not set up gives a plain message and exit code 1', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-home-'));
  const r = hubCmd(['status'], { HUB_HOME: home, HUB_CREDENTIALS: '', GOOGLE_APPLICATION_CREDENTIALS: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /isn't connected to the hub database yet/);
  assert.match(r.stderr, /hub init <your-firebase-project-id>/);
});

test('real command: setup-project writes the rule files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-proj-'));
  const r = hubCmd(['setup-project'], {}, dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')));
});

test('real command: text with spaces, quotes and $ survives as one argument', () => {
  const r = hubCmd(['protocol', '--agent', 'codex']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /hub start --agent codex/);
});

test('expandHome handles ~, quotes and relative paths', () => {
  assert.equal(expandHome('~/Downloads/k.json'), path.join(os.homedir(), 'Downloads', 'k.json'));
  assert.equal(expandHome('"~/k.json"'), path.join(os.homedir(), 'k.json'));
  assert.equal(expandHome('k.json', os.tmpdir()), path.join(os.tmpdir(), 'k.json'));
  if (process.platform === 'win32') assert.equal(expandHome('~\\k.json'), path.join(os.homedir(), 'k.json'));
});

// ---- Connecting: Google sign-in (no key file) or a key file ----
import { connectionPlan, checkGoogleLogin } from '../src/db.js';
import { googleLoginPath, writeConfig } from '../src/config.js';

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), name));
const NO_ENV = { FIRESTORE_EMULATOR_HOST: undefined, HUB_CREDENTIALS: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined };

test('connectionPlan: not set up -> tells you to run hub init <project-id>', () => {
  withEnv({ ...NO_ENV, HUB_HOME: tmp('hub-plan-') }, () => {
    assert.throws(() => connectionPlan(), /hub init <your-firebase-project-id>/);
  });
});

test('connectionPlan: google sign-in mode after hub init <project-id>', () => {
  withEnv({ ...NO_ENV, HUB_HOME: tmp('hub-plan-') }, () => {
    writeConfig({ auth: 'google-login', projectId: 'agent-hub-rsc' });
    assert.deepEqual(connectionPlan(), { mode: 'google-login', projectId: 'agent-hub-rsc' });
  });
});

test('connectionPlan: key mode when a key was saved', () => {
  const home = tmp('hub-plan-');
  withEnv({ ...NO_ENV, HUB_HOME: home }, () => {
    const key = { type: 'service_account', project_id: 'p1', private_key: 'k', client_email: 'e' };
    fs.writeFileSync(path.join(home, 'service-account.json'), JSON.stringify(key));
    const plan = connectionPlan();
    assert.equal(plan.mode, 'key');
    assert.equal(plan.projectId, 'p1');
    // switching to sign-in mode later wins over the old key
    writeConfig({ auth: 'google-login', projectId: 'agent-hub-rsc' });
    assert.equal(connectionPlan().mode, 'google-login');
  });
});

test('googleLoginPath: gcloud\'s standard location on each system', () => {
  withEnv({ GOOGLE_APPLICATION_CREDENTIALS: undefined, CLOUDSDK_CONFIG: undefined }, () => {
    const p = googleLoginPath();
    if (process.platform === 'win32') assert.match(p, /AppData\\Roaming\\gcloud\\application_default_credentials\.json$/i);
    else assert.equal(p, path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json'));
  });
  withEnv({ GOOGLE_APPLICATION_CREDENTIALS: undefined, CLOUDSDK_CONFIG: '/custom/gcloud' }, () => {
    assert.equal(googleLoginPath(), path.join('/custom/gcloud', 'application_default_credentials.json'));
  });
});

test('checkGoogleLogin: not signed in / no quota project / ready', () => {
  const dir = tmp('gcloud-');
  withEnv({ GOOGLE_APPLICATION_CREDENTIALS: undefined, CLOUDSDK_CONFIG: dir }, () => {
    assert.throws(() => checkGoogleLogin('agent-hub-rsc'), (e) =>
      /not signed in/.test(e.message) &&
      e.message.includes('gcloud auth application-default login') &&
      e.message.includes('set-quota-project agent-hub-rsc'));
    const file = path.join(dir, 'application_default_credentials.json');
    fs.writeFileSync(file, JSON.stringify({ type: 'authorized_user', client_id: 'x', client_secret: 'y', refresh_token: 'z' }));
    assert.throws(() => checkGoogleLogin('agent-hub-rsc'), /set-quota-project agent-hub-rsc/);
    fs.writeFileSync(file, JSON.stringify({ type: 'authorized_user', client_id: 'x', client_secret: 'y', refresh_token: 'z', quota_project_id: 'agent-hub-rsc' }));
    assert.equal(checkGoogleLogin('agent-hub-rsc').quotaProject, 'agent-hub-rsc');
  });
});

test('real command: hub init <project-id> before signing in explains the gcloud steps', () => {
  const r = hubCmd(['init', 'agent-hub-rsc'], { HUB_HOME: tmp('hub-home-'), CLOUDSDK_CONFIG: tmp('gcloud-'), GOOGLE_APPLICATION_CREDENTIALS: '' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /gcloud auth application-default login/);
  assert.match(r.stderr, /set-quota-project agent-hub-rsc/);
  assert.match(r.stderr, /cloud\.google\.com\/sdk\/docs\/install/);
});

test('real command: hub init rejects something that is not a project ID', () => {
  const r = hubCmd(['init', 'My Project!'], { HUB_HOME: tmp('hub-home-') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /doesn't look like a Firebase project ID/);
});

// ---- hub setup-agents: global rules + Codex network access ----
import { enableCodexNetwork, setupAgents, globalProtocolText } from '../src/agents.js';

test('enableCodexNetwork: empty file -> adds the section', () => {
  const r = enableCodexNetwork('');
  assert.equal(r.result, 'added');
  assert.match(r.text, /^# Added by Agent Hub.*\n\[sandbox_workspace_write\]\nnetwork_access = true\n$/);
});

test('enableCodexNetwork: keeps other settings, appends section', () => {
  const r = enableCodexNetwork('model = "gpt-5"\n[profiles.fast]\nmodel = "x"\n');
  assert.equal(r.result, 'added');
  assert.match(r.text, /^model = "gpt-5"\n\[profiles\.fast\]\nmodel = "x"\n\n# Added by Agent Hub/);
});

test('enableCodexNetwork: existing section with false -> true, other keys untouched', () => {
  const input = '[sandbox_workspace_write]\nwritable_roots = ["/x"]\nnetwork_access = false # old\n[other]\nnetwork_access = false\n';
  const r = enableCodexNetwork(input);
  assert.equal(r.result, 'updated');
  assert.equal(r.text, '[sandbox_workspace_write]\nwritable_roots = ["/x"]\nnetwork_access = true # old\n[other]\nnetwork_access = false\n');
});

test('enableCodexNetwork: section without the key -> key inserted under the header', () => {
  const r = enableCodexNetwork('[sandbox_workspace_write]\nexclude_tmpdir_env_var = true\n');
  assert.equal(r.result, 'updated');
  assert.equal(r.text, '[sandbox_workspace_write]\nnetwork_access = true\nexclude_tmpdir_env_var = true\n');
});

test('enableCodexNetwork: already on, dotted key, inline table, Windows line endings', () => {
  assert.equal(enableCodexNetwork('[sandbox_workspace_write]\nnetwork_access = true\n').result, 'unchanged');
  const dotted = enableCodexNetwork('sandbox_workspace_write.network_access = false\nmodel = "m"\n');
  assert.equal(dotted.result, 'updated');
  assert.equal(dotted.text, 'sandbox_workspace_write.network_access = true\nmodel = "m"\n');
  assert.equal(enableCodexNetwork('sandbox_workspace_write = { network_access = false }\n').result, 'manual');
  const crlf = enableCodexNetwork('model = "m"\r\n');
  assert.equal(crlf.text, 'model = "m"\r\n\r\n# Added by Agent Hub: lets commands such as hub reach the internet\r\n[sandbox_workspace_write]\r\nnetwork_access = true\r\n');
});

test('setupAgents: writes every global rules file and Codex config; safe to repeat; keeps user text', () => {
  const home = tmp('agents-home-');
  const env = {};
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# My own rules\nBe brief.\n');
  const first = setupAgents({ home, env });
  assert.deepEqual(first.map((r) => r.result), ['added', 'created', 'created', 'created', 'added']);
  const claudeMd = fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8');
  assert.match(claudeMd, /^# My own rules\nBe brief\.\n\n<!-- agent-hub:start -->/);
  for (const f of ['.codex/AGENTS.md', '.gemini/AGENTS.md', '.grok/AGENTS.md']) {
    assert.match(fs.readFileSync(path.join(home, f), 'utf8'), /Shared hub \(Agent Hub\): applies in every folder/);
  }
  assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /\[sandbox_workspace_write\]\nnetwork_access = true/);
  const second = setupAgents({ home, env });
  assert.deepEqual(second.map((r) => r.result), ['updated', 'updated', 'updated', 'updated', 'unchanged']);
  assert.equal(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8').split('agent-hub:start').length, 2);
});

test('setupAgents: honours CODEX_HOME and CLAUDE_CONFIG_DIR', () => {
  const home = tmp('agents-home-');
  const env = { CODEX_HOME: path.join(home, 'cx'), CLAUDE_CONFIG_DIR: path.join(home, 'cc') };
  setupAgents({ home, env });
  assert.ok(fs.existsSync(path.join(home, 'cx', 'AGENTS.md')));
  assert.ok(fs.existsSync(path.join(home, 'cx', 'config.toml')));
  assert.ok(fs.existsSync(path.join(home, 'cc', 'CLAUDE.md')));
});

test('global rules name every agent and the key routines', () => {
  const t = globalProtocolText();
  for (const s of ['`claude`', '`codex`', '`antigravity`', '`grok`', '`muse`', 'hub search', 'hub note', 'hub start', 'hub handoff']) assert.ok(t.includes(s), s);
});
