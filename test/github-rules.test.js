// AH-0284 step 1: the GitHub ruleset checks in `hub doctor` (src/github-rules.js). A fake GitHub, no network.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubRulesChecks, makeGithubApi, parseGithubRemote } from '../src/github-rules.js';
import { runDoctor } from '../src/doctor.js';

const repo = { owner: 'casey', name: 'hub' };
const base = '/repos/casey/hub';
const OWNER = { login: 'casey', id: 7 };

/** A fake GitHub: routes maps a path to { status, json } or a function. */
function fake(routes) {
  const seen = [];
  const api = async (p) => {
    seen.push(p);
    const r = routes[p];
    if (r === undefined) return { status: 404, json: null };
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r() : r;
  };
  api.seen = seen;
  return api;
}
const ok = (json) => ({ status: 200, json });
const repoInfo = (extra = {}) => ok({ default_branch: 'main', owner: OWNER, allow_auto_merge: false, ...extra });
const rule = (type) => ({ type });
const ruleset = (id, name, { rules = [], bypass = [], enforcement = 'active', include = ['~DEFAULT_BRANCH'] } = {}) => ({
  id, name, enforcement, conditions: { ref_name: { include, exclude: [] } }, rules, bypass_actors: bypass,
});
const admin = (mode) => ({ actor_type: 'RepositoryRole', actor_id: 5, bypass_mode: mode });
const names = (checks) => checks.filter((c) => c.status === 'warn').map((c) => c.detail);
const CLOUD = /Cloud sessions that post as the owner/;

function routesWith({ rules = [rule('update')], rulesets = [], details = {}, admins = [[OWNER]], info = repoInfo() } = {}) {
  const r = { [base]: info, [`${base}/rules/branches/main`]: ok(rules), [`${base}/rulesets?includes_parents=false&per_page=100&page=1`]: ok(rulesets.map((x) => ({ id: x.id, enforcement: x.enforcement }))) };
  for (const x of rulesets) r[`${base}/rulesets/${x.id}`] = ok(details[x.id] || x);
  admins.forEach((page, i) => { r[`${base}/collaborators?permission=admin&per_page=100&page=${i + 1}`] = ok(page); });
  return r;
}

test('parseGithubRemote reads owner and name', () => {
  assert.deepEqual(parseGithubRemote('https://github.com/casey/hub.git'), { owner: 'casey', name: 'hub' });
  assert.deepEqual(parseGithubRemote('git@github.com:casey/hub'), { owner: 'casey', name: 'hub' });
  assert.equal(parseGithubRemote('https://example.com/x/y'), null);
});

test('T1.1 no update rule warns with the fix text', async () => {
  const checks = await githubRulesChecks({ repo, api: fake(routesWith({ rules: [rule('pull_request')] })), signedIn: false });
  const w = names(checks);
  assert.equal(w.length, 1);
  assert.match(w[0], /main has no "Restrict updates" rule, so any GitHub sign-in with write access can merge\. Fix: follow "Casey's steps for step 1" in docs\/plans\/AH-0284-only-casey-merges\.md\./);
});

test('T1.2 update rule present is ok', async () => {
  const checks = await githubRulesChecks({ repo, api: fake(routesWith()), signedIn: false });
  assert.deepEqual(names(checks), []);
  assert.ok(checks.some((c) => c.status === 'ok' && c.label === 'Restrict updates'));
});

test('T1.3 and T1.9 extra bypass actors and a second admin are named; disabled and unrelated rulesets ignored', async () => {
  const protect = ruleset(1, 'Protect main', { rules: [rule('pull_request')], bypass: [admin('pull_request'), { actor_type: 'Team', actor_id: 9, bypass_mode: 'always' }] });
  const only = ruleset(2, 'Only Casey merges', { rules: [rule('update')], bypass: [admin('exempt'), { actor_type: 'Integration', actor_id: 11, bypass_mode: 'exempt' }] });
  const off = ruleset(3, 'Disabled', { enforcement: 'disabled', bypass: [{ actor_type: 'Team', actor_id: 1, bypass_mode: 'always' }] });
  const other = ruleset(4, 'Other branch', { include: ['refs/heads/dev'], bypass: [{ actor_type: 'Team', actor_id: 2, bypass_mode: 'always' }] });
  const api = fake(routesWith({ rulesets: [protect, only, off, other], admins: [[OWNER], []] }));
  const w = names(await githubRulesChecks({ repo, api, signedIn: true }));
  assert.deepEqual(w, ['Protect main can be bypassed by Team 9', 'Only Casey merges can be bypassed by Integration 11']);
  const clean = fake(routesWith({ rulesets: [{ ...protect, bypass_actors: [admin('pull_request')] }, { ...only, bypass_actors: [admin('exempt')] }], admins: [[OWNER]] }));
  assert.deepEqual(names(await githubRulesChecks({ repo, api: clean, signedIn: true })), []);
  const two = fake(routesWith({ rulesets: [protect, only].map((x) => ({ ...x, bypass_actors: [admin(x.id === 2 ? 'exempt' : 'pull_request')] })), admins: [Array.from({ length: 100 }, (_, i) => ({ login: i ? `u${i}` : 'casey' })), [{ login: 'late-admin' }]] }));
  const w2 = names(await githubRulesChecks({ repo, api: two, signedIn: true }));
  assert.ok(w2.some((d) => /late-admin/.test(d)), 'finds the admin on page two');
});

test('T1.4 an update ruleset whose bypass is not exempt warns; Protect main with pull_request is fine', async () => {
  const only = ruleset(2, 'Only Casey merges', { rules: [rule('update')], bypass: [admin('always')] });
  const w = names(await githubRulesChecks({ repo, api: fake(routesWith({ rulesets: [only] })), signedIn: true }));
  assert.equal(w.length, 1);
  assert.match(w[0], /Only Casey merges: .*"always", not "exempt".*bypass box.*CI check is skipped/);
});

test('T1.5 allow_auto_merge warns', async () => {
  const w = names(await githubRulesChecks({ repo, api: fake(routesWith({ info: repoInfo({ allow_auto_merge: true }) })), signedIn: false }));
  assert.deepEqual(w, ['auto-merge is on (the hub never turns it on; turn it off in the repository settings)']);
});

test('T1.6 no ruleset-read sign-in gives an info line and no warning; omitted bypass data is info', async () => {
  const checks = await githubRulesChecks({ repo, api: fake(routesWith()), signedIn: false });
  assert.ok(checks.some((c) => c.status === 'info' && c.detail === 'Bypass list not checked (no sign-in that can read rulesets).'));
  assert.deepEqual(names(checks), []);
  const noBypass = ruleset(1, 'Protect main', { rules: [rule('pull_request')] });
  delete noBypass.bypass_actors;
  const c2 = await githubRulesChecks({ repo, api: fake(routesWith({ rulesets: [noBypass] })), signedIn: true });
  assert.deepEqual(names(c2), []);
  assert.ok(c2.some((c) => c.status === 'info' && /Bypass list not checked/.test(c.detail)));
});

test('T1.7 and T1.10 404, 403 and network errors are info, and the cloud line appears exactly once', async () => {
  for (const r of [{ status: 404, json: null }, { status: 403, json: null }, new Error('offline')]) {
    const checks = await githubRulesChecks({ repo, api: fake({ [base]: r }), signedIn: false });
    assert.deepEqual(checks.filter((c) => c.status !== 'info'), []);
    assert.equal(checks.filter((c) => CLOUD.test(c.detail)).length, 1);
  }
  const rl = { ...routesWith(), [`${base}/rules/branches/main`]: { status: 403, json: null } };
  const checks = await githubRulesChecks({ repo, api: fake(rl), signedIn: false });
  assert.deepEqual(names(checks), []);
  assert.equal(checks.filter((c) => CLOUD.test(c.detail)).length, 1);
});

test('makeGithubApi parses gh api -i output and the unauthenticated fetch', async () => {
  const run = async (cmd, args) => {
    assert.equal(cmd, 'gh');
    assert.ok(args.includes('-i'));
    return { code: 0, out: 'HTTP/2.0 200 OK\nContent-Type: application/json\n\n{"default_branch":"main"}' };
  };
  assert.deepEqual(await makeGithubApi({ run, signedIn: true })('/x'), { status: 200, json: { default_branch: 'main' } });
  const fetchImpl = async (url) => { assert.equal(url, 'https://api.github.com/x'); return { status: 404, json: async () => ({ message: 'Not Found' }) }; };
  assert.equal((await makeGithubApi({ run, signedIn: false, fetchImpl })('/x')).status, 404);
});

test('T1.8 doctor puts the checks under GitHub, in the JSON-shaped list, without network', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fs = await import('node:fs');
  fs.mkdirSync(`${dir}/.git`);
  fs.writeFileSync(`${dir}/.git/config`, '[remote "origin"]\n\turl = https://github.com/casey/hub.git\n');
  const api = fake(routesWith({ rules: [] }));
  const checks = await runDoctor({
    run: async () => ({ code: 1, out: '' }), has: () => false, env: { AGENT_HUB_HOME: dir }, home: dir, cwd: dir, project: 'p', githubApi: api,
  });
  const gh = checks.filter((c) => c.group === 'GitHub');
  assert.ok(gh.some((c) => c.status === 'warn' && /Restrict updates/.test(c.detail)));
  assert.ok(gh.some((c) => CLOUD.test(c.detail)));
  const groups = checks.map((c) => c.group).filter((g, i, a) => g !== a[i - 1]);
  assert.equal(new Set(groups).size, groups.length, 'each group appears once');
});

test('T1.9 checks later ruleset pages even after a full page of disabled rulesets', async () => {
  const routes = routesWith({ rulesets: Array.from({ length: 100 }, (_, id) =>
    ruleset(id, 'old', { enforcement: 'disabled' })) });
  routes[`${base}/rulesets?includes_parents=false&per_page=100&page=2`] = ok([{ id: 101 }]);
  routes[`${base}/rulesets/101`] = ok(ruleset(101, 'Late', {
    bypass: [{ actor_type: 'Team', actor_id: 42 }],
  }));
  const checks = await githubRulesChecks({ repo, api: fake(routes), signedIn: true });
  assert.match(names(checks).join(), /Late can be bypassed by Team 42/);
});

test('fnmatch include and exclude patterns, and non-branch rulesets', async () => {
  const bypass = [{ actor_type: 'Team', actor_id: 3, bypass_mode: 'always' }];
  const run = async (rs) => names(await githubRulesChecks({ repo, api: fake(routesWith({ rulesets: [rs] })), signedIn: true }));
  for (const inc of ['refs/heads/m*', 'refs/heads/*', 'refs/heads/ma?n', 'refs/heads/[lm]ain', 'refs/heads/{dev,main}', 'refs/heads/**', '**/main']) {
    assert.deepEqual(await run(ruleset(1, 'R', { include: [inc], bypass })), ['R can be bypassed by Team 3'], inc);
  }
  assert.deepEqual(await run(ruleset(1, 'R', { include: ['refs/heads/dev*'], bypass })), []);
  const all = ruleset(1, 'R', { include: ['~ALL'], bypass });
  assert.deepEqual(await run({ ...all, conditions: { ref_name: { include: ['~ALL'], exclude: ['refs/heads/m*'] } } }), []);
  assert.deepEqual(await run({ ...all, target: 'tag' }), []);
});

test('parseGithubRemote rejects look-alike hosts', () => {
  assert.equal(parseGithubRemote('https://notgithub.com/casey/hub'), null);
  assert.deepEqual(parseGithubRemote('ssh://git@github.com/casey/hub.git'), { owner: 'casey', name: 'hub' });
});

test('makeGithubApi handles CRLF, redirects and missing headers', async () => {
  const mk = (out, code = 0) => makeGithubApi({ run: async () => ({ code, out }), signedIn: true })('/x');
  assert.deepEqual(await mk('HTTP/2.0 200 OK\r\nA: b\r\n\r\n{"a":1}'), { status: 200, json: { a: 1 } });
  assert.deepEqual(await mk('HTTP/1.1 301 Moved\nLocation: y\n\nHTTP/2.0 200 OK\n\n{"a":2}'), { status: 200, json: { a: 2 } });
  assert.deepEqual(await mk('{"a":3}'), { status: 200, json: { a: 3 } });
  assert.equal((await mk('HTTP/2.0 404 Not Found\n\n{"message":"x"}', 1)).status, 404);
});

test('403 on the admin list is info, not a warning', async () => {
  const routes = routesWith({ rulesets: [ruleset(1, 'R', { bypass: [admin('always')] })] });
  routes[`${base}/collaborators?permission=admin&per_page=100&page=1`] = { status: 403, json: null };
  const checks = await githubRulesChecks({ repo, api: fake(routes), signedIn: true });
  assert.deepEqual(names(checks), []);
  assert.ok(checks.some((c) => c.status === 'info' && /Bypass list not checked/.test(c.detail)));
});
