import { HubError } from '../src/errors.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mintJobToken, signAppJwt, GithubAppError } from '../src/github-app.js';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startJob } from '../src/delegate.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
const app = { appId: 123, installationId: 456, keyPath: '/fake/claude.pem' };
const repo = { owner: 'o', name: 'agent-hub' };
const readFile = () => pem;
const T0 = 1_800_000_000_000;

function fake(responses) {
  const calls = [];
  const sleeps = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return { status: r.status, headers: { get: (k) => (r.headers || {})[k] ?? null }, json: async () => r.json };
  };
  return { calls, sleeps, fetchImpl, sleep: async (ms) => { sleeps.push(ms); }, now: () => T0 };
}
const ok = { status: 201, json: { token: 'ghs_' + 'Ab3'.repeat(12), expires_at: '2026-12-12T17:00:00Z' } };
const mint = (f, extra = {}) => mintJobToken({ ai: 'claude', app, repo, readFile, ...f, ...extra });

test('T2.1 JWT is RS256, has iss, lifetime <= 10 min, verifies with the public key', () => {
  const jwt = signAppJwt({ appId: 123, privateKey: pem, now: () => T0 });
  const [h, b, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'RS256', typ: 'JWT' });
  const body = JSON.parse(Buffer.from(b, 'base64url'));
  assert.equal(body.iss, '123');
  assert.ok(body.exp - body.iat <= 600);
  assert.equal(body.iat, T0 / 1000 - 60);
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${b}`);
  assert.ok(v.verify(publicKey, Buffer.from(s, 'base64url')));
});

test('T2.2/T2.3 token request names one repository and exactly contents + pull_requests write', async () => {
  const f = fake([ok]);
  const r = await mint(f);
  assert.equal(r.token, ok.json.token);
  assert.equal(r.expiresAt, '2026-12-12T17:00:00Z');
  assert.equal(f.calls[0].url, 'https://api.github.com/app/installations/456/access_tokens');
  assert.deepEqual(JSON.parse(f.calls[0].opts.body), { repositories: ['agent-hub'], permissions: { contents: 'write', pull_requests: 'write' } });
  // No way to ask for more: extra options are ignored.
  const g = fake([ok]);
  await mint(g, { permissions: { administration: 'write' }, repositories: ['x', 'y'] });
  assert.deepEqual(JSON.parse(g.calls[0].opts.body), { repositories: ['agent-hub'], permissions: { contents: 'write', pull_requests: 'write' } });
});

test('T2.6 error messages, retries and delays, with no secret in them', async () => {
  const bad = async (responses, extra) => {
    const f = fake(responses);
    const err = await mint(f, extra).then(() => null, (e) => e);
    assert.ok(err instanceof GithubAppError);
    assert.ok(err instanceof HubError);
    assert.ok(!/ghs_|BEGIN|eyJ/.test(err.message), err.message);
    return { err, f };
  };
  let x = await bad([{ status: 401 }]);
  assert.equal(x.err.message, `GitHub did not accept claude's app key. Make a new private key and run "hub github app-key claude".`);
  x = await bad([{ status: 404 }]);
  assert.equal(x.err.message, `claude's app isn't installed on agent-hub.`);
  x = await bad([{ status: 422 }]);
  assert.equal(x.err.message, 'App permissions insufficient for agent-hub.');
  const limited = { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(T0 / 1000 + 30) } };
  x = await bad([limited, limited]);
  assert.equal(x.err.message, 'GitHub rate limit for claude.');
  assert.deepEqual(x.f.sleeps, [30000]);
  assert.equal(x.f.calls.length, 2);
  x = await bad([new Error('down'), new Error('down')]);
  assert.equal(x.err.message, 'Cannot reach GitHub for claude.');
  assert.deepEqual(x.f.sleeps, [2000]);
  assert.equal(x.f.calls.length, 2);
  // one retry then success
  const f = fake([new Error('blip'), ok]);
  assert.equal((await mint(f)).token, ok.json.token);
  assert.deepEqual(f.sleeps, [2000]);
});

test('key file missing and invalid key', async () => {
  const f = fake([ok]);
  const missing = await mint(f, { readFile: () => { throw new Error('ENOENT'); } }).then(() => null, (e) => e);
  assert.equal(missing.message, `The key for claude's GitHub app can't be read at /fake/claude.pem.`);
  const invalid = await mint(f, { readFile: () => '-----BEGIN RSA PRIVATE KEY-----\nnope\n-----END RSA PRIVATE KEY-----' }).then(() => null, (e) => e);
  assert.equal(invalid.message, 'Invalid private key for claude.');
  assert.ok(!invalid.message.includes('nope'));
  assert.equal(f.calls.length, 0);
});

test('T2.6 signs again after a rate limit wait longer than the JWT lifetime', async () => {
  const reset = T0 / 1000 + 1200;
  const f = fake([{ status: 403, headers: { 'x-ratelimit-reset': String(reset) } }, ok]);
  let time = T0;
  await mint(f, { now: () => time, sleep: async (ms) => { time += ms; } });
  const claims = f.calls.map(({ opts }) => JSON.parse(Buffer.from(opts.headers.Authorization.split('.')[1], 'base64url')));
  assert.equal(claims[0].iat, T0 / 1000 - 60);
  assert.equal(claims[1].iat, reset - 60);
});

test('T2.1 rejects non-RSA keys before contacting GitHub', async () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const f = fake([ok]);
  await assert.rejects(mint(f, { readFile: () => ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) }),
    { code: 'invalid-key', message: 'Invalid private key for claude.' });
  assert.equal(f.calls.length, 0);
});

test('T2.6 forbidden requests fail immediately even with a future quota reset', async () => {
  for (const headers of [{}, { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(T0 / 1000 + 3600) }]) {
    const f = fake([{ status: 403, headers }, ok]);
    await assert.rejects(mint(f), { code: 'http', message: "GitHub answered 403 for claude's app." });
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.sleeps, []);
  }
});

test('T2.6 Retry-After takes precedence over quota reset, with a minute fallback', async () => {
  const quota = { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(T0 / 1000 + 3600) };
  for (const [status, headers, delay] of [
    [403, { ...quota, 'retry-after': '5' }, 5000],
    [429, { ...quota, 'retry-after': new Date(T0 + 7000).toUTCString() }, 7000],
    [429, {}, 60000],
  ]) {
    const f = fake([{ status, headers }, ok]);
    await mint(f);
    assert.deepEqual(f.sleeps, [delay]);
    assert.equal(f.calls.length, 2);
  }
});

function temporaryHome(t) {
  const previous = process.env.HUB_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-app-'));
  process.env.HUB_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HUB_HOME;
    else process.env.HUB_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('T2.12 mint requires a private operator directory and regular key file', { skip: !process.getuid }, async (t) => {
  const folder = path.join(temporaryHome(t), 'github-apps');
  fs.mkdirSync(folder, { mode: 0o700 });
  const keyPath = path.join(folder, 'claude.pem');
  fs.writeFileSync(keyPath, pem, { mode: 0o600 });
  const f = fake([ok]);
  const attempt = (file = keyPath) => mint(f, { app: { ...app, keyPath: file }, readFile: undefined });
  const outside = path.join(path.dirname(folder), 'outside.pem');
  fs.writeFileSync(outside, pem, { mode: 0o600 });
  await assert.rejects(attempt(outside), { code: 'key-unreadable' });
  fs.renameSync(folder, folder + '.real');
  fs.symlinkSync(folder + '.real', folder);
  await assert.rejects(attempt(), { code: 'key-unreadable' });
  fs.unlinkSync(folder);
  fs.renameSync(folder + '.real', folder);
  fs.chmodSync(folder, 0o755);
  await assert.rejects(attempt(), { code: 'key-unreadable' });
  fs.chmodSync(folder, 0o700);
  fs.chmodSync(keyPath, 0o644);
  await assert.rejects(attempt(), { code: 'key-unreadable' });
  fs.chmodSync(keyPath, 0o600);
  fs.renameSync(keyPath, keyPath + '.real');
  fs.symlinkSync(keyPath + '.real', keyPath);
  await assert.rejects(attempt(), { code: 'key-unreadable' });
  assert.equal(f.calls.length, 0);
  fs.unlinkSync(keyPath);
  fs.renameSync(keyPath + '.real', keyPath);
  assert.equal((await attempt()).token, ok.json.token);
});

test('T2.16 refuse credentials before writing instructions or starting a runner', (t) => {
  const dir = temporaryHome(t);
  for (const details of [pem, ok.json.token, signAppJwt({ appId: 123, privateKey: pem })]) {
    const task = { id: 'AH-0284', title: 'Job', phase: 'dev', askedBy: 'claude', details };
    assert.throws(() => startJob({
      agent: 'codex', task, dir, config: { guard: { secrets: 'off' } },
      spawnFn: () => assert.fail('started'),
    }), { message: 'Job instructions contain a possible private key, GitHub installation token or signed JWT.' });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'runs')), []);
  }
});

test('T2.16 allow identifiers and short dotted strings in recalled job text', (t) => {
  const dir = temporaryHome(t);
  const task = {
    id: 'AH-0284', title: 'Job', phase: 'dev', askedBy: 'claude',
    details: 'Rename ghs_installation_token_fixture',
    lastReview: { note: 'Check eyJabc.def.ghi' },
  };
  const { pid, file } = startJob({
    agent: 'codex', task, dir, config: { guard: { secrets: 'off' } },
    spawnFn: () => ({ pid: 123 }),
  });
  assert.equal(pid, 123);
  const instructions = fs.readFileSync(file, 'utf8');
  assert.ok(instructions.includes(task.details));
  assert.ok(instructions.includes(task.lastReview.note));
});

test('T2.9 runner PATH guards GitHub calls and preserves helper stdin and exit status', { skip: process.platform === 'win32' }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { runnerEnv } = await import('../src/delegate.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-gh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = path.join(dir, 'calls');
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\necho "$@" >> "$HOME/calls"\ncat\nexit 7\n', { mode: 0o755 });
  const env = runnerEnv('codex', { HOME: dir, PATH: dir + path.delimiter + process.env.PATH });
  const call = (args) => spawnSync('gh', args.split(' '), { env, input: 'fixture', encoding: 'utf8' });
  for (const args of ['pr merge', 'pr merge --auto', 'pr review --approve', 'pr review -a', 'pr review --approve=true',
    'api graphql', 'api repos/o/r/rulesets', 'api repos/o/r/pulls/1/merge', 'auth token', '--repo o/r pr merge']) {
    const r = call(args);
    assert.equal(r.status, 1, args);
    assert.equal(r.stderr.trim(), 'GitHub action refused in a hub job.');
  }
  assert.ok(!fs.existsSync(record));
  for (const args of ['pr view 7', 'auth git-credential get']) {
    const r = call(args);
    assert.equal(r.status, 7, r.stderr);
    assert.equal(r.stdout, 'fixture');
  }
  assert.equal(fs.readFileSync(record, 'utf8'), 'pr view 7\nauth git-credential get\n');
});

test('T2.9 job guard removes aliases and Hub can still call the underlying CLI', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const { runnerEnv } = await import('../src/delegate.js');
  const { ghEnv } = await import('../src/gh-env.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-gh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = fileURLToPath(new URL('../src/job-bin', import.meta.url));
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(bin, alias, 'junction');
  const env = runnerEnv('codex', { SystemRoot: process.env.SystemRoot, PATH: [alias, dir].join(path.delimiter) });
  assert.deepEqual(ghEnv({ Path: alias, PATH: env.PATH }), { PATH: dir });
  assert.equal(ghEnv({}).PATH, '');
  const call = (...args) => spawnSync(process.execPath, [path.join(alias, 'gh'), ...args],
    { env, encoding: 'utf8', timeout: 5000 });
  assert.match(call('api', 'repos/o/r').stderr, /GitHub action refused/);
  if (process.platform === 'win32') {
    fs.copyFileSync(process.execPath, path.join(dir, 'gh.exe'));
    assert.equal(call('--version').stdout.trim(), process.version);
    return;
  }
  const record = path.join(dir, 'gh.calls');
  fs.writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\necho "$@" >> "$0.calls"\necho ok\n', { mode: 0o755 });
  assert.equal(call('pr', 'view').stdout.trim(), 'ok');
  const client = new URL('../src/github.js', import.meta.url);
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { ghRunner } from '${client.href}'; await ghRunner()(['api', 'repos/o/r']);`],
    { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(record, 'utf8'), 'pr view\napi repos/o/r\n');
});

test('T2.10/T2.17: app approvals on linked PRs raise doctor warnings without review credit', async () => {
  const { syncTaskGithubPrReview } = await import('../src/sync.js');
  const { appApprovalChecks, formatDoctor } = await import('../src/doctor.js');
  const task = { id: 'AH-284', project: 'p', links: {
    pr: 'https://github.com/o/r/pull/10', extra: 'https://github.com/o/r/pull/11',
  } };
  const cfg = { github: { apps: { codex: { ...app, slug: 'custom' } } } };
  const notes = new Map();
  let recorded;
  const hub = {
    upsertNote: async (n) => notes.set(n.key, { ...n, status: 'open' }),
    recordGithubPrReview: async ({ reviews }) => { recorded = reviews; },
  };
  const human = { user: { login: 'person' }, state: 'APPROVED' };
  const gh = {
    pullRequest: async () => ({ head: { sha: 'a'.repeat(40) } }),
    pullRequestReviews: async (_, id) => [
      { id, user: { login: 'Custom[bot]' }, state: 'APPROVED' }, human,
    ],
  };
  await syncTaskGithubPrReview(hub, gh, task, cfg);
  assert.equal(notes.size, 2);
  await syncTaskGithubPrReview(hub, gh, task, { ...cfg, review: { acceptGithubReview: true } });
  assert.deepEqual(recorded, [human]);
  assert.equal(notes.size, 2);
  const [first, second] = notes.values();
  assert.equal(first.severity, 'high');
  assert.deepEqual(first.taskIds, [task.id]);
  second.status = 'fixed';
  hub.col = () => ({ where: () => ({ get: async () => ({
    docs: [...notes.values()].map((n) => ({ data: () => n })),
  }) }) });
  const checks = await appApprovalChecks(hub);
  assert.equal(checks.length, 1);
  assert.match(formatDoctor(checks), /custom\[bot\] approved PR #10\. No AI approves on GitHub\./);
});
