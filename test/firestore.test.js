// Runs against the local Firestore emulator: npm run test:emulator
// (skipped automatically when the emulator isn't running).
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hub } from '../src/store.js';
import { run } from '../src/cli.js';

const HOST = process.env.FIRESTORE_EMULATOR_HOST;
const PROJECT_ID = process.env.HUB_PROJECT_ID || 'demo-agent-hub';
const skip = HOST ? false : 'Firestore emulator not running (use npm run test:emulator)';

let db;
let clock;
const now = () => clock;
const hub = () => new Hub(db, { now, staleHours: 6 });
const advance = (hours) => (clock = new Date(clock.getTime() + hours * 3600e3));

before(async () => {
  if (!HOST) return;
  const { getDb } = await import('../src/db.js');
  db = getDb();
});

beforeEach(async () => {
  if (!HOST) return;
  clock = new Date('2026-11-28T10:00:00Z');
  const res = await fetch(`http://${HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: 'DELETE' });
  assert.ok(res.ok, 'could not clear the emulator');
});

test('add, claim, done', { skip }, async () => {
  const h = hub();
  const t1 = await h.addTask({ title: 'Login page', project: 'app' });
  const t2 = await h.addTask({ title: 'Fix crash', project: 'app', priority: 1 });
  await h.addTask({ title: 'Other', project: 'site' });

  const c = await h.claim({ agent: 'claude', project: 'app' });
  assert.equal(c.id, t2.id, 'high priority first');
  assert.equal(c.claimedBy, 'claude');

  const again = await h.claim({ agent: 'claude', project: 'app' });
  assert.equal(again.id, t2.id, 'claiming again resumes the same task');
  assert.equal(again.resumed, true);

  const g = await h.claim({ agent: 'antigravity', project: 'app' });
  assert.equal(g.id, t1.id, 'second agent gets the next task');

  await assert.rejects(h.claim({ agent: 'grok', project: 'app', taskId: t2.id }), /being worked on by claude/);

  const d = await h.done({ taskId: t2.id, agent: 'claude', summary: 'fixed null check' });
  assert.equal(d.status, 'done');
  await assert.rejects(h.done({ taskId: t2.id, agent: 'claude' }), /already marked done/);

  const open = await h.openTasks('app');
  assert.deepEqual(open.map((t) => t.id), [t1.id]);
  const finished = await h.doneTasks({ project: 'app' });
  assert.deepEqual(finished.map((t) => t.id), [t2.id]);
});

test('two agents claiming at the same moment never get the same task', { skip }, async () => {
  const h = hub();
  for (let i = 0; i < 3; i++) await h.addTask({ title: `task ${i}`, project: 'race' });
  const agents = ['claude', 'antigravity', 'grok', 'muse', 'extra'];
  const results = await Promise.all(agents.map((agent) => hub().claim({ agent, project: 'race' })));
  const got = results.filter(Boolean).map((t) => t.id);
  assert.equal(got.length, 3, 'three tasks handed out');
  assert.equal(new Set(got).size, 3, 'no task handed out twice');
  assert.equal(results.filter((r) => r === null).length, 2, 'the other two get nothing');
  const claimed = (await h.openTasks('race')).filter((t) => t.status === 'claimed');
  assert.equal(claimed.length, 3);
});

test('handoff returns the task to the queue and the next agent continues it first', { skip }, async () => {
  const h = hub();
  const old = await h.addTask({ title: 'Older task', project: 'app' });
  advance(1);
  const t = await h.addTask({ title: 'Big feature', project: 'app' });
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });

  const ho = await h.handoff({ agent: 'claude', project: 'app', summary: 'built half the API', next: 'write the tests', files: ['api.js'] });
  assert.deepEqual(ho.released.map((x) => x.id), [t.id]);

  const proj = await h.getProject('app');
  assert.equal(proj.lastHandoff.summary, 'built half the API');
  assert.equal(proj.lastHandoff.next, 'write the tests');

  advance(1);
  const s = await h.start({ agent: 'antigravity', project: 'app' });
  assert.equal(s.task.id, t.id, 'half-done task is picked before the older untouched one');
  assert.equal(s.task.lastHandoff.next, 'write the tests');
  assert.equal(s.lastHandoff.agent, 'claude');
  assert.ok(s.todo.some((x) => x.id === old.id));

  const hist = await h.handoffHistory({ project: 'app' });
  assert.equal(hist.length, 1);
  assert.deepEqual(hist[0].files, ['api.js']);
});

test('a task left claimed for hours (agent cut off) can be taken over', { skip }, async () => {
  const h = hub();
  const t = await h.addTask({ title: 'Abandoned', project: 'app' });
  await h.claim({ agent: 'grok', project: 'app' });
  advance(2);
  assert.equal(await h.claim({ agent: 'muse', project: 'app' }), null, 'too recent to take');
  advance(5);
  const taken = await h.claim({ agent: 'muse', project: 'app' });
  assert.equal(taken.id, t.id);
  assert.equal(taken.tookOverFrom, 'grok');
});

test('release and --force', { skip }, async () => {
  const h = hub();
  const t = await h.addTask({ title: 'Thing', project: 'app' });
  await h.claim({ agent: 'claude', project: 'app' });
  const forced = await h.claim({ agent: 'antigravity', project: 'app', taskId: t.id, force: true });
  assert.equal(forced.claimedBy, 'antigravity');
  const r = await h.release({ taskId: t.id, agent: 'antigravity' });
  assert.equal(r.status, 'todo');
  await assert.rejects(h.release({ taskId: t.id, agent: 'antigravity' }), /isn't claimed/);
});

test('notes: save and search across projects', { skip }, async () => {
  const h = hub();
  await h.addNote({ title: 'Competitor pricing', body: 'Acme charges $20/month for the pro plan.', tags: ['pricing', 'research'], source: 'https://example.com', project: 'app', agent: 'antigravity' });
  advance(1);
  await h.addNote({ title: 'Hosting options', body: 'Cloud Run vs Workers; pricing is similar at low volume.', project: 'site', agent: 'claude' });
  advance(1);
  await h.addNote({ title: 'Unrelated', body: 'Meeting notes', project: 'site' });

  const hits = await h.searchNotes('pricing');
  assert.deepEqual(hits.map((n) => n.title), ['Competitor pricing', 'Hosting options']);
  const scoped = await h.searchNotes('pricing', { project: 'site' });
  assert.deepEqual(scoped.map((n) => n.title), ['Hosting options']);
  assert.equal((await h.searchNotes('zebra')).length, 0);
  const recent = await h.recentNotes({ limit: 2 });
  assert.deepEqual(recent.map((n) => n.title), ['Unrelated', 'Hosting options']);
});

test('usage limits: out, auto-expiry, back, start marks available', { skip }, async () => {
  const h = hub();
  await h.setOut({ agent: 'Claude', until: new Date(clock.getTime() + 2 * 3600e3), note: 'weekly limit' });
  await h.setOut({ agent: 'grok' });
  let as = await h.agents();
  assert.deepEqual(as.map((a) => [a.name, a.status]), [['claude', 'out'], ['grok', 'out']]);
  advance(3);
  as = await h.agents();
  assert.equal(as.find((a) => a.name === 'claude').status, 'available', 'expired limit shows as available');
  assert.equal(as.find((a) => a.name === 'grok').status, 'out', 'no end time: stays out');
  await h.start({ agent: 'grok', project: 'x' });
  as = await h.agents();
  assert.equal(as.find((a) => a.name === 'grok').status, 'available');
});

test('cli end to end', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  const out = [];
  const h = hub();
  const ctx = { getHub: () => h, print: (s) => out.push(s), cwd: dir, now };
  const cli = (...args) => run([...args, '--project', 'demo'], ctx).then(() => out.at(-1));

  assert.match(await cli('add', 'Write', 'docs', '--details', 'README first', '--priority', '1'), /^Added DEM-0001 to demo \(phase: planning\): Write docs/);
  const started = await cli('start', '--agent', 'claude');
  assert.match(started, /Your task \(claude\):\n {2}DEM-0001 {2}Write docs\n {2}Phase: planning   Your role: planner\n {4}README first/);
  const id = 'DEM-0001';

  assert.match(await cli('handoff', '--agent', 'claude', '--summary', 'outlined it', '--next', 'fill in setup'), /back in the queue/);
  const s2 = await cli('start', '--agent', 'antigravity');
  assert.match(s2, /Where it was left \(claude, just now\):\n {2}Did: {2}outlined it\n {2}Next: fill in setup/);
  assert.match(await cli('done', id, '--agent', 'antigravity', '--summary', 'wrote it'), /^Done:/);
  assert.match(await cli('tasks', '--done'), /done by antigravity/);
  assert.match(await cli('start', '--agent', 'grok'), /No open tasks in "demo"/);

  assert.match(await cli('note', 'API', 'limits', '--body', 'Gemini free tier: N requests/day', '--tags', 'limits', '--agent', 'antigravity'), /^Saved note n-/);
  assert.match(await cli('search', 'limits'), /API limits {2}\[limits\]/);
  assert.match(await cli('out', 'claude', '--until', '2h', '--note', 'weekly cap'), /claude marked out of usage until .* \(in 2h\)/);
  assert.match(await cli('agents'), /claude +OUT of usage until .* - weekly cap/);
  assert.match(await cli('status'), /Last handoff:\n {2}claude, just now:/);

  const json = JSON.parse(await cli('status', '--json'));
  assert.equal(json.project, 'demo');
  assert.ok(Array.isArray(json.agents));
});

test('task IDs: readable, sequential per project, unique project codes', { skip }, async () => {
  const h = hub();
  const a1 = await h.addTask({ title: 'one', project: 'agent-hub' });
  const a2 = await h.addTask({ title: 'two', project: 'agent-hub' });
  const b1 = await h.addTask({ title: 'other', project: 'auth-helper' }); // also "AH": gets a different code
  const w1 = await h.addTask({ title: 'site', project: 'website', phase: 'dev' });
  assert.deepEqual([a1.id, a2.id, b1.id, w1.id], ['AH-0001', 'AH-0002', 'AH2-0001', 'WEB-0001']);
  assert.equal(w1.phase, 'dev');
  const same = await Promise.all([1, 2, 3, 4, 5].map((i) => hub().addTask({ title: `race ${i}`, project: 'agent-hub' })));
  assert.equal(new Set(same.map((t) => t.id)).size, 5, 'no duplicate IDs when created at the same moment');
  await assert.rejects(h.addTask({ title: 'x', project: 'p', phase: 'nope' }), /Unknown phase "nope"/);
});

test('phases: forward, skip, back; roles and history logged; review-by-same-AI warning', { skip }, async () => {
  const h = hub();
  const t = await h.addTask({ title: 'Login page', project: 'app', agent: 'user' });
  const c = await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  assert.equal(c.claimedRole, 'planner');
  advance(1);
  let r = await h.setPhase({ taskId: t.id, phase: 'dev', agent: 'claude', note: 'skipping spec: tiny change' });
  assert.deepEqual([r.from, r.phase, r.status, r.claimedBy], ['planning', 'dev', 'todo', null], 'skips a phase and goes back to the queue');
  const d = await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  assert.equal(d.claimedRole, 'developer');
  advance(1);
  await h.setPhase({ taskId: t.id, phase: 'review', agent: 'claude' });
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id, role: 'reviewer' });
  advance(1);
  r = await h.setPhase({ taskId: t.id, phase: 'dev', agent: 'claude', note: 'review found a bug' });
  assert.match(r.warnings[0], /same AI that developed it \(claude\)/);
  await h.claim({ agent: 'codex', project: 'app', taskId: t.id });
  r = await h.setPhase({ taskId: t.id, phase: 'review', agent: 'codex' });
  assert.equal(r.status, 'todo', 'by default the task goes back to the queue for the next phase');
  await h.linkTask({ taskId: t.id, kind: 'PR', url: 'https://github.com/x/y/pull/1', agent: 'codex' });
  await h.addTaskNote({ taskId: t.id, agent: 'grok', role: 'reviewer', note: 'looks good' });
  await h.claim({ agent: 'grok', project: 'app', taskId: t.id });
  r = await h.setPhase({ taskId: t.id, phase: 'deploy', agent: 'grok', keep: true });
  assert.equal(r.warnings.length, 1, 'different AIs developed and reviewed it: no same-AI warning');
  assert.match(r.warnings[0], /dev work wasn't reviewed by another AI/, 'but no verdict was recorded');
  assert.deepEqual([r.status, r.claimedBy, r.claimedRole], ['claimed', 'grok', 'deployer'], '--keep: grok carries on, now as deployer');
  const done = await h.done({ taskId: t.id, agent: 'grok', summary: 'shipped' });
  assert.deepEqual([done.phase, done.status], ['done', 'done']);
  const reopened = await h.setPhase({ taskId: t.id, phase: 'dev', agent: 'claude', note: 'regression' });
  assert.equal(reopened.status, 'todo', 'going back from done reopens the task');

  const task = await h.getTask(t.id);
  assert.equal(task.links.pr, 'https://github.com/x/y/pull/1');
  const ev = await h.taskEvents(t.id);
  assert.deepEqual(ev.map((e) => e.action), ['created', 'claimed', 'phase', 'claimed', 'phase', 'claimed', 'phase', 'claimed', 'phase', 'link', 'note', 'claimed', 'phase', 'done', 'phase']);
  assert.deepEqual(ev.filter((e) => e.action === 'claimed').map((e) => `${e.agent}:${e.role}`), ['claude:planner', 'claude:developer', 'claude:reviewer', 'codex:developer', 'grok:deployer'].slice(0, 4).concat(['grok:reviewer']));
  assert.ok(ev.every((e) => e.at instanceof Date));
  const board = await h.board({ project: 'app' });
  assert.deepEqual(board.dev.map((x) => x.id), [t.id]);
});

test('knowledge base: types, task links, edit history, memory at start', { skip }, async () => {
  const h = hub();
  const t = await h.addTask({ title: 'Pick a database', project: 'app' });
  const dec = await h.addNote({ title: 'Use Firestore', body: 'Free tier, no server.', type: 'decision', project: 'app', agent: 'claude', taskIds: [t.id.toLowerCase()] });
  await h.addNote({ title: 'Never commit keys', body: 'Use gcloud sign-in.', type: 'gotcha', project: null, agent: 'codex' });
  await h.addNote({ title: 'Other project choice', type: 'decision', project: 'site' });
  await assert.rejects(h.addNote({ title: 'x', type: 'opinion' }), /Unknown note type/);
  assert.deepEqual(dec.taskIds, [t.id]);
  const ev = await h.taskEvents(t.id);
  assert.match(ev.at(-1).note, /knowledge: n-\w+ Use Firestore/);

  advance(1);
  const edited = await h.editNote({ id: dec.id, body: 'Free tier, no server, offline emulator for tests.', agent: 'grok' });
  assert.equal(edited.version, 2);
  const versions = await h.noteVersions(dec.id);
  assert.deepEqual(versions.map((v) => [v.version, v.body]), [[1, 'Free tier, no server.']]);
  assert.equal((await h.searchNotes('emulator')).length, 1, 'search finds the new wording');

  const mem = await h.memory('app');
  assert.deepEqual(mem.decisions.map((n) => n.title), ['Use Firestore']);
  assert.deepEqual(mem.gotchas.map((n) => n.title), ['Never commit keys'], 'global gotchas count for every project');
  const s = await h.start({ agent: 'claude', project: 'app' });
  assert.equal(s.memory.decisions[0].id, dec.id);
  assert.deepEqual((await h.listNotes({ project: 'app', type: 'decision' })).map((n) => n.title), ['Use Firestore']);
});

test('export: Markdown files for tasks, boards and knowledge, committed and pushed to a git remote', { skip }, async () => {
  const { collect, render, writeExport, gitCommitPush, gitPull } = await import('../src/export.js');
  const { execFileSync } = await import('node:child_process');
  const h = hub();
  const t = await h.addTask({ title: 'Ship it', project: 'app', agent: 'claude' });
  await h.setPhase({ taskId: t.id, phase: 'review', agent: 'claude', note: 'ready | for review' });
  await h.linkTask({ taskId: t.id, kind: 'pr', url: 'https://github.com/x/y/pull/2' });
  await h.addNote({ title: 'Use Firestore', body: 'Because.', type: 'decision', project: 'app', taskIds: [t.id] });
  await h.addNote({ title: 'Global tip', type: 'howto', project: null });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-'));
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const g = (...a) => execFileSync('git', a, { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, work);
  g('-C', work, 'config', 'user.name', 'Test');
  g('-C', work, 'config', 'user.email', 'test@example.com');

  gitPull(work); // empty remote: nothing to pull, no error
  writeExport(work, render({ ...(await collect(h)), generatedAt: clock }));
  const read = (rel) => fs.readFileSync(path.join(work, rel), 'utf8');
  const taskMd = read(`tasks/app/${t.id}.md`);
  assert.match(taskMd, new RegExp(`^---\nid: "${t.id}"\ntitle: "Ship it"\nproject: "app"\nphase: "review"`));
  assert.match(taskMd, /\| claude \| planner \| phase planning → review: ready \\\| for review \|/);
  assert.match(taskMd, /- \*\*pr:\*\* <https:\/\/github.com\/x\/y\/pull\/2>/);
  assert.match(taskMd, /## Knowledge\n\n- \[Use Firestore\]\(\.\.\/\.\.\/kb\/app\/decision\/use-firestore--n-\w+\.md\) \(decision\)/);
  assert.match(read('tasks/app/BOARD.md'), new RegExp(`## review \\(1\\)\n\n- \\[${t.id}\\]\\(${t.id}.md\\) Ship it`));
  assert.match(read('kb/app/README.md'), /## decision\n\n- \[Use Firestore\]\(decision\/use-firestore--n-\w+\.md\)/);
  assert.ok(fs.readdirSync(path.join(work, 'kb', '_global', 'howto')).length === 1);
  assert.match(read('README.md'), /- \*\*app:\*\* \[task board\]\(tasks\/app\/BOARD\.md\), \[knowledge\]\(kb\/app\/README\.md\)/);

  assert.equal(gitCommitPush(work, 'export 1'), 'pushed');
  assert.match(g('--git-dir', remote, 'log', '--oneline'), /export 1/);
  writeExport(work, render({ ...(await collect(h)), generatedAt: clock }));
  assert.equal(gitCommitPush(work, 'export 2'), 'unchanged', 'nothing new: no empty commit');
  // a removed note disappears from the export
  const notes = await h.listNotes({ limit: 50 });
  await h.col('notes').doc(notes.find((n) => n.title === 'Global tip').id).delete();
  writeExport(work, render({ ...(await collect(h)), generatedAt: clock }));
  assert.ok(!fs.existsSync(path.join(work, 'kb', '_global')));
  assert.equal(gitCommitPush(work, 'export 3', false), 'committed');
});

/** An in-memory stand-in for GitHub with the same methods hub uses. */
class FakeGitHub {
  constructor(clockFn) {
    this.clock = clockFn;
    this.issues = new Map();
    this.comments = new Map(); // issue number -> [{id, body, user, updated_at}]
    this.labels = new Set();
    this.nextIssue = 1;
    this.nextComment = 1000;
    this.calls = [];
    this.fail = null;
  }
  stamp() { return new Date(this.clock()).toISOString(); }
  check(what) { this.calls.push(what); if (this.fail && this.fail.test(what)) throw new Error(`fake GitHub refused ${what}`); }
  async ensureLabels() { this.check('labels'); }
  async repoExists(repo) { return repo === 'me/app'; }
  async createIssue(repo, { title, body, labels }) {
    this.check('create');
    const number = this.nextIssue++;
    this.issues.set(number, { number, title, body, labels, state: 'open', state_reason: null, comments: 0, html_url: `https://github.com/${repo}/issues/${number}`, user: { login: 'hub' }, updated_at: this.stamp() });
    return { number, url: `https://github.com/${repo}/issues/${number}` };
  }
  async updateIssue(repo, number, patch) {
    this.check('update');
    Object.assign(this.issues.get(number), patch, { updated_at: this.stamp() });
  }
  async comment(repo, number, body, login = 'hub') {
    this.check('comment');
    const list = this.comments.get(number) || [];
    list.push({ id: this.nextComment++, body, user: { login }, updated_at: this.stamp() });
    this.comments.set(number, list);
    const i = this.issues.get(number);
    i.comments = list.length;
    i.updated_at = this.stamp();
  }
  async issuesSince(repo, since) {
    return [...this.issues.values()].filter((i) => !since || i.updated_at >= since).map((i) => ({ ...i }));
  }
  async commentsSince(repo, number, since) {
    return (this.comments.get(number) || []).filter((c) => !since || c.updated_at >= since);
  }
  // what a person does on github.com
  personOpens(title, body = '') {
    const number = this.nextIssue++;
    this.issues.set(number, { number, title, body, labels: [], state: 'open', comments: 0, html_url: `https://github.com/me/app/issues/${number}`, user: { login: 'lisa' }, updated_at: this.stamp() });
    return number;
  }
  personCloses(number, reason = 'completed') { Object.assign(this.issues.get(number), { state: 'closed', state_reason: reason, updated_at: this.stamp() }); }
  personReopens(number) { Object.assign(this.issues.get(number), { state: 'open', state_reason: 'reopened', updated_at: this.stamp() }); }
  personComments(number, body) { return this.comment('me/app', number, body, 'lisa'); }
}

test('GitHub issues: tasks become issues, changes are posted, and GitHub closes, reopens and adds tasks', { skip }, async () => {
  const { syncProject, pushTask } = await import('../src/sync.js');
  const { TASK_MARKER_RE, EVENT_MARKER } = await import('../src/github.js');
  const h = hub();
  const gh = new FakeGitHub(now);
  const out = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubgh-'));
  const ctx = { getHub: () => h, getGitHub: () => gh, print: (s) => out.push(s), cwd: dir, now };
  const cli = async (...a) => { out.length = 0; await run([...a, '--project', 'app'], ctx); return out.join('\n'); };

  // Not linked: task commands never touch GitHub.
  const before = await h.addTask({ title: 'Existing task', project: 'app', details: 'made before linking' });
  await cli('task', 'note', before.id, 'still local', '--agent', 'claude');
  assert.equal(gh.calls.length, 0);
  assert.match(await cli('github', 'status'), /isn't linked/);

  // A person had already opened an issue on GitHub.
  const early = gh.personOpens('Typo on the home page', 'The word "teh"');
  await assert.rejects(cli('github', 'link', 'me/missing'), /Can't reach me\/missing/);
  let text = await cli('github', 'link', 'me/app');
  assert.match(text, /Linked "app" to https:\/\/github.com\/me\/app/);
  assert.match(text, /1 open issue\(s\) added as tasks: APP-0002 \(#1\)/);
  const imported = await h.getTask('APP-0002');
  assert.equal(imported.title, 'Typo on the home page');
  assert.equal(imported.github.issue, early);
  assert.match(gh.comments.get(early)[0].body, /Tracked in Agent Hub as \*\*APP-0002\*\*/);
  assert.deepEqual(gh.issues.get(early).labels, ['agent-hub', 'phase: planning', 'P2'], 'imported issue gets labels');
  // The existing task got its own issue, with a hidden marker and its history.
  const t1 = await h.getTask(before.id);
  const issue1 = gh.issues.get(t1.github.issue);
  assert.equal(issue1.title, `${before.id}: Existing task`);
  assert.equal(issue1.body.match(TASK_MARKER_RE)[1], before.id);
  assert.match(gh.comments.get(t1.github.issue)[0].body, /\*\*user\*\* \(creator\) created this task[\s\S]*\*\*claude\*\* \(planner\) noted: still local/);

  // A new task and its phase change show up on GitHub straight away.
  text = await cli('task', 'new', 'Add search', '--agent', 'codex', '--priority', '1');
  const t3 = await h.getTask('APP-0003');
  const n3 = t3.github.issue;
  assert.deepEqual(gh.issues.get(n3).labels, ['agent-hub', 'phase: planning', 'P1']);
  advance(0.1);
  await cli('task', 'phase', t3.id, 'dev', '--agent', 'claude', '--note', 'spec is obvious');
  assert.deepEqual(gh.issues.get(n3).labels, ['agent-hub', 'phase: dev', 'P1']);
  assert.match(gh.comments.get(n3).at(-1).body, /\*\*claude\*\* \(planner\) moved it `planning` → `dev`: spec is obvious/);
  assert.ok(gh.comments.get(n3).at(-1).body.includes(EVENT_MARKER));
  const commentsBefore = gh.comments.get(n3).length;
  await pushTask(h, gh, t3.id);
  assert.equal(gh.comments.get(n3).length, commentsBefore, 'nothing new: nothing posted twice');

  // Finishing closes the issue; a cancelled task is closed as "not planned".
  advance(0.1);
  await cli('done', t3.id, '--agent', 'claude', '--summary', 'shipped');
  assert.equal(gh.issues.get(n3).state, 'closed');
  assert.equal(gh.issues.get(n3).state_reason, 'completed');
  await cli('task', 'phase', before.id, 'cancelled', '--agent', 'claude');
  assert.equal(gh.issues.get(t1.github.issue).state_reason, 'not_planned');

  // People on GitHub: close one, reopen another, comment, open a new issue.
  advance(0.1);
  gh.personCloses(early);
  gh.personReopens(n3);
  await gh.personComments(n3, 'Search misses accented words');
  const fresh = gh.personOpens('Dark mode', 'Please');
  advance(0.1);
  text = await cli('start', '--agent', 'grok');
  assert.match(text, /GitHub \(me\/app\): 1 new issue\(s\) added as tasks; closed on GitHub: APP-0002; reopened on GitHub: APP-0003; 1 comment\(s\) added to task history/);
  assert.equal((await h.getTask('APP-0002')).phase, 'done');
  const re = await h.getTask(t3.id);
  assert.equal(re.phase, 'dev', 'reopened: back to the phase it was last worked in');
  const hist = await h.taskEvents(t3.id);
  assert.ok(hist.some((e) => e.agent === 'github' && e.note === '@lisa on GitHub: Search misses accented words'));
  assert.ok(!hist.some((e) => e.agent === 'github' && e.note.includes('Tracked in Agent Hub')), "hub's own comments aren't copied back");
  assert.equal((await h.getTask('APP-0004')).github.issue, fresh);
  assert.equal(gh.issues.get(n3).state, 'open');
  assert.deepEqual(gh.issues.get(n3).labels, ['agent-hub', 'phase: dev', 'P1']);
  // The person's comment and the github-made changes aren't echoed back to GitHub.
  assert.ok(!gh.comments.get(n3).some((c) => c.user.login === 'hub' && /on GitHub/.test(c.body)));

  // Syncing again (even reading back over the same minutes) adds nothing twice.
  const events = (await h.taskEvents(t3.id)).length;
  const s2 = await syncProject(h, gh, 'app');
  assert.deepEqual([s2.imported.length, s2.closed.length, s2.reopened.length, s2.comments], [0, 0, 0, 0]);
  assert.equal((await h.taskEvents(t3.id)).length, events);

  // GitHub down: the command still works, the task is marked, and sync catches up later.
  gh.fail = /comment|update/;
  advance(0.1);
  text = await cli('task', 'note', t3.id, 'offline note', '--agent', 'claude');
  assert.match(text, /Added to APP-0003's history\.\nNote: GitHub not updated for APP-0003/);
  assert.equal((await h.getTask(t3.id)).githubDirty, true);
  assert.match(await cli('github', 'status'), /Waiting to be sent: APP-0003/);
  gh.fail = null;
  const s3 = await syncProject(h, gh, 'app');
  assert.ok(s3.pushed >= 1);
  assert.equal((await h.getTask(t3.id)).githubDirty, false);
  assert.match(gh.comments.get(n3).at(-1).body, /offline note/);
  // --no-github leaves GitHub alone.
  const calls = gh.calls.length;
  await cli('task', 'note', t3.id, 'quiet', '--agent', 'claude', '--no-github');
  assert.equal(gh.calls.length, calls);

  assert.match(await cli('github', 'unlink'), /no longer linked/);
  await cli('task', 'note', t3.id, 'after unlink', '--agent', 'claude');
  assert.equal(gh.calls.length, calls, 'unlinked: GitHub is left alone');
});

test('reviews: a different AI reviews; gates hold a task until it passes; changes and fail go back to the author', { skip }, async () => {
  const h = hub();
  const t = await h.addTask({ title: 'Password reset', project: 'app', phase: 'spec' });
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });

  // Gates off: moving on without a review is allowed, with a warning.
  let m = await h.setPhase({ taskId: t.id, phase: 'design', agent: 'claude' });
  assert.equal(m.phase, 'design');
  assert.match(m.warnings.join(), /spec work wasn't reviewed/);
  await h.setPhase({ taskId: t.id, phase: 'spec', agent: 'claude', note: 'back for a proper review' });

  // Gates on: the task waits for a reviewer instead of moving.
  await h.setGates('app', true);
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  m = await h.setPhase({ taskId: t.id, phase: 'design', agent: 'claude', note: 'spec ready' });
  assert.equal(m.waitingReview, true);
  let cur = await h.getTask(t.id);
  assert.equal(cur.phase, 'spec');
  assert.deepEqual([cur.review.phase, cur.review.next, cur.review.author, cur.status], ['spec', 'design', 'claude', 'todo']);

  // The author isn't handed its own review; another AI is, as reviewer, without becoming the spec's author.
  assert.equal(await h.claim({ agent: 'claude', project: 'app' }), null);
  const r = await h.claim({ agent: 'codex', project: 'app' });
  assert.equal(r.id, t.id);
  assert.equal(r.claimedRole, 'reviewer');
  assert.equal((await h.getTask(t.id)).workedBy.spec, 'claude');
  await assert.rejects(h.review({ taskId: t.id, agent: 'claude', verdict: 'pass' }), /claude did the spec work .* a different AI should review it/s);
  await assert.rejects(h.review({ taskId: t.id, agent: 'codex', verdict: 'fail' }), /Say what must change/);

  // FAIL: back to its author in the same phase, who is offered it first; it needs another review.
  let v = await h.review({ taskId: t.id, agent: 'codex', verdict: 'fail', note: 'No expiry time for the link' });
  assert.deepEqual([v.phase, v.status, v.returnedTo, v.review], ['spec', 'todo', 'claude', null]);
  const other = await h.addTask({ title: 'Something else', project: 'app', priority: 1 });
  assert.equal((await h.claim({ agent: 'claude', project: 'app' })).id, t.id, 'returned work comes back to its author first');
  m = await h.setPhase({ taskId: t.id, phase: 'design', agent: 'claude', note: 'added expiry' });
  assert.equal(m.waitingReview, true, 'after a fail, another review is needed');

  // PASS: it moves on to the phase that was asked for, by itself.
  await h.claim({ agent: 'grok', project: 'app', taskId: t.id });
  v = await h.review({ taskId: t.id, agent: 'grok', verdict: 'pass' });
  assert.equal(v.movedTo, 'design');
  cur = await h.getTask(t.id);
  assert.deepEqual([cur.phase, cur.reviews.spec.verdict, cur.reviews.spec.by, cur.workedBy.spec], ['design', 'pass', 'grok', 'claude']);

  // Skipping design and dev work is fine (only the phase being left is checked); dev -> review needs no gate.
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  m = await h.setPhase({ taskId: t.id, phase: 'dev', agent: 'claude', force: true });
  assert.match(m.warnings.join(), /without a review of the design work \(--force\)/);
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  m = await h.setPhase({ taskId: t.id, phase: 'review', agent: 'claude' });
  assert.equal(m.phase, 'review');
  // Code review: the developer isn't given it.
  assert.notEqual((await h.claim({ agent: 'claude', project: 'app' }))?.id, t.id);
  await h.release({ taskId: other.id, agent: 'claude' });
  await h.claim({ agent: 'codex', project: 'app', taskId: t.id });
  // PASS WITH CHANGES in code review: back to dev for the developer, then on without a second review.
  v = await h.review({ taskId: t.id, agent: 'codex', verdict: 'changes', note: 'rename resetToken' });
  assert.deepEqual([v.movedTo, v.returnedTo], ['dev', 'claude']);
  await h.claim({ agent: 'claude', project: 'app', taskId: t.id });
  m = await h.setPhase({ taskId: t.id, phase: 'deploy', agent: 'claude', note: 'renamed' });
  assert.equal(m.phase, 'deploy');
  assert.equal(m.warnings.length, 0);
  // Going back to dev means new work: it needs a fresh review.
  m = await h.setPhase({ taskId: t.id, phase: 'dev', agent: 'claude' });
  assert.equal(m.reviews.dev, undefined);

  const hist = await h.taskEvents(t.id);
  assert.deepEqual(hist.filter((e) => e.action === 'review').map((e) => `${e.agent}:${e.from}:${e.verdict}`), ['codex:spec:fail', 'grok:spec:pass', 'codex:dev:changes']);
  assert.equal(hist.filter((e) => e.action === 'review-requested').length, 2);

  // The cli shows the reviewer what to do.
  const out = [];
  const ctx = { getHub: () => h, print: (s) => out.push(s), cwd: os.tmpdir(), now };
  await h.done({ taskId: other.id, agent: 'claude' });
  const t2 = await h.addTask({ title: 'Runbook for reset', project: 'app', phase: 'runbook', priority: 1 });
  await h.claim({ agent: 'claude', project: 'app', taskId: t2.id });
  await run(['task', 'phase', t2.id, 'deploy', '--agent', 'claude', '--project', 'app'], ctx);
  assert.match(out.join('\n'), /waiting for another AI to review the runbook work/);
  out.length = 0;
  await run(['start', '--agent', 'muse', '--project', 'app'], ctx);
  assert.match(out.join('\n'), /You are reviewing the runbook work, done by claude[\s\S]*hub task review APP-0003 pass\|changes\|fail --agent muse/);
  out.length = 0;
  await run(['task', 'review', t2.id, 'pass', '--agent', 'muse', '--project', 'app'], ctx);
  assert.match(out.join('\n'), /Review of APP-0003's runbook work: PASS\.\nIt moved on to deploy\./);
  out.length = 0;
  await run(['task', 'gates', '--project', 'app'], ctx);
  assert.match(out.join('\n'), /Review gates for "app" are ON/);
});

test('knowledge: confidence and evidence, decisions amended or reversed, findings and open questions in memory', { skip }, async () => {
  const h = hub();
  const fact = await h.addNote({ title: 'API limit is 100/min', type: 'fact', project: 'app', agent: 'grok', confidence: 'proposed' });
  assert.deepEqual([fact.confidence, fact.evidence], ['proposed', []]);
  await assert.rejects(h.addNote({ title: 'x', type: 'fact', project: 'app', confidence: 'maybe' }), /Unknown confidence "maybe"/);
  // Evidence makes it confirmed (unless said otherwise), and the old version is kept.
  const checked = await h.editNote({ id: fact.id, evidence: 'Got 429 after 100 calls', method: 'tested', agent: 'claude' });
  assert.equal(checked.confidence, 'confirmed');
  assert.deepEqual(checked.evidence.map((e) => [e.method, e.agent, e.detail]), [['tested', 'claude', 'Got 429 after 100 calls']]);
  assert.equal((await h.noteVersions(fact.id))[0].confidence, 'proposed');

  // Decisions: active by default; a new one can amend an old one; reversed ones drop out of memory.
  const d1 = await h.addNote({ title: 'Use REST', type: 'decision', project: 'app' });
  assert.equal(d1.status, 'active');
  const d2 = await h.addNote({ title: 'Use GraphQL', type: 'decision', project: 'app', replaces: d1.id, agent: 'codex' });
  assert.equal(d2.replaces, d1.id);
  const old = await h.getNote(d1.id);
  assert.deepEqual([old.status, old.supersededBy], ['amended', d2.id]);
  const d3 = await h.addNote({ title: 'Cache for an hour', type: 'decision', project: 'app' });
  await h.editNote({ id: d3.id, status: 'reversed' });
  await assert.rejects(h.editNote({ id: d3.id, status: 'open' }), /Unknown decision status "open"/);
  await assert.rejects(h.addNote({ title: 'x', type: 'fact', project: 'app', replaces: d1.id }), /--replaces is for decisions/);
  await assert.rejects(h.editNote({ id: fact.id, status: 'fixed' }), /fact entries don't have a status/);

  // Findings and questions.
  const f1 = await h.addNote({ title: 'No rate limiting on login', type: 'finding', severity: 'high', project: 'app' });
  const f2 = await h.addNote({ title: 'Typo in footer', type: 'finding', severity: 'low', project: 'app' });
  const f3 = await h.addNote({ title: 'Slow search', type: 'finding', project: 'app' });
  assert.deepEqual([f1.status, f3.severity], ['open', 'medium']);
  await assert.rejects(h.addNote({ title: 'x', type: 'fact', severity: 'high', project: 'app' }), /Only findings have a severity/);
  const q = await h.addNote({ title: 'Which payment provider?', type: 'question', project: 'app' });

  let m = await h.memory('app');
  assert.deepEqual(m.decisions.map((n) => n.title), ['Use GraphQL'], 'only decisions in force');
  assert.deepEqual(m.findings.map((n) => n.title), ['No rate limiting on login', 'Slow search'], 'open, serious first, low left out');
  assert.deepEqual(m.questions.map((n) => n.title), ['Which payment provider?']);

  await h.editNote({ id: f1.id, status: 'fixed' });
  const a = await h.editNote({ id: q.id, answer: 'Stripe', settledBy: d2.id, agent: 'user' });
  assert.deepEqual([a.status, a.answer, a.settledBy, a.answeredBy], ['answered', 'Stripe', d2.id, 'user']);
  await assert.rejects(h.editNote({ id: fact.id, answer: 'x' }), /isn't a question/);
  m = await h.memory('app');
  assert.deepEqual([m.findings.map((n) => n.title), m.questions.length], [['Slow search'], 0]);
  assert.deepEqual((await h.listNotes({ project: 'app', type: 'finding', status: 'open' })).map((n) => n.title).sort(), ['Slow search', 'Typo in footer']);
  assert.ok((await h.searchNotes('stripe')).some((n) => n.id === q.id), 'answers are searchable');

  // cli
  const out = [];
  const ctx = { getHub: () => h, print: (s) => out.push(s), cwd: os.tmpdir(), now };
  const cli = async (...args) => { out.length = 0; await run([...args, '--project', 'app'], ctx); return out.join('\n'); };
  assert.match(await cli('note', 'Use gRPC', '--type', 'decision', '--replaces', d2.id, '--agent', 'claude'), new RegExp(`${d2.id} is now marked amended`));
  assert.match(await cli('note', 'Is the logo final?', '--type', 'question'), /Saved question/);
  assert.match(await cli('memory'), /\[decision\] Use gRPC[\s\S]*\[finding, medium, open\] Slow search[\s\S]*\[open question\] Is the logo final\?/);
  assert.match(await cli('show', fact.id), /\[fact, confirmed\] API limit[\s\S]*Evidence:\n  - \(tested, claude\) Got 429 after 100 calls/);
  assert.match(await cli('show', q.id), /Answer \(user\): Stripe  \[settled by n-/);
  await assert.rejects(cli('note', 'answer', q.id), /What's the answer\?/);
});

test('Claude Code hooks: memory at session start; one reminder before stopping with a task claimed', { skip }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hubhook-'));
  const prev = process.env.HUB_HOME;
  process.env.HUB_HOME = home;
  try {
    const h = hub();
    const out = [];
    const hook = async (kind, input) => {
      out.length = 0;
      await run(['hook', kind], { getHub: () => h, print: (s) => out.push(s), cwd: os.tmpdir(), now, stdin: JSON.stringify(input) });
      return out.join('\n');
    };
    const dir = path.join(home, 'webapp');
    fs.mkdirSync(dir);
    assert.equal(await hook('session-start', { cwd: dir }), '', 'not a hub project: nothing');
    const t = await h.addTask({ title: 'Checkout page', project: 'webapp' });
    await h.addNote({ title: 'Prices include VAT', type: 'decision', project: 'webapp' });
    await h.addNote({ title: 'Who approves refunds?', type: 'question', project: 'webapp' });
    let text = await hook('session-start', { cwd: dir, source: 'startup' });
    assert.match(text, /hub project "webapp"; you are the agent `claude`[\s\S]*hub start --agent claude[\s\S]*\[decision\] Prices include VAT[\s\S]*\[open question\] Who approves refunds\?/);

    // Stop: nothing until a task has been claimed for a while; then one reminder per session.
    await h.claim({ agent: 'claude', project: 'webapp', taskId: t.id });
    assert.equal(await hook('stop', { cwd: dir, session_id: 's1' }), '');
    advance(1);
    const r = JSON.parse(await hook('stop', { cwd: dir, session_id: 's1' }));
    assert.equal(r.decision, 'block');
    assert.match(r.reason, new RegExp(`still have ${t.id} claimed[\\s\\S]*hub handoff --agent claude`));
    assert.equal(await hook('stop', { cwd: dir, session_id: 's1', stop_hook_active: true }), '', 'loop-safe');
    assert.equal(await hook('stop', { cwd: dir, session_id: 's1' }), '', 'only once per session');
    assert.notEqual(await hook('stop', { cwd: dir, session_id: 's2' }), '', 'a new session gets its own reminder');
    await h.done({ taskId: t.id, agent: 'claude' });
    assert.equal(await hook('stop', { cwd: dir, session_id: 's3' }), '', 'nothing claimed: no reminder');
    // A broken database never breaks the session.
    out.length = 0;
    await run(['hook', 'session-start'], { getHub: () => { throw new Error('not set up'); }, print: (s) => out.push(s), cwd: dir, now, stdin: '' });
    assert.equal(out.join(''), '');
  } finally {
    if (prev === undefined) delete process.env.HUB_HOME;
    else process.env.HUB_HOME = prev;
  }
});

test('MCP tools work end to end: start, new task, phase, note, search, handoff', { skip }, async () => {
  const { callTool } = await import('../src/mcp.js');
  const h = hub();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hubmcp-'));
  const proj = path.join(dir, 'shop');
  fs.mkdirSync(proj);
  const ctx = { getHub: () => h, cwd: os.tmpdir(), now };
  const call = async (name, args = {}, agent = 'codex') => {
    const r = await callTool({ name, args: { folder: proj, ...args }, run, ctx, agent });
    return { ...r, text: r.content[0].text };
  };
  let r = await call('hub_task_new', { title: 'Cart page', details: 'Show items', priority: 1 });
  assert.match(r.text, /Added SHO-0001 to shop/);
  r = await call('hub_start');
  assert.match(r.text, /Your task \(codex\):\n  SHO-0001  Cart page/);
  r = await call('hub_task_phase', { id: 'SHO-0001', phase: 'dev', note: 'plan is simple' });
  assert.match(r.text, /SHO-0001: planning -> dev/);
  r = await call('hub_note', { title: 'Prices in cents', type: 'decision', body: 'Avoids rounding', tasks: ['SHO-0001'] });
  assert.match(r.text, /Saved decision n-\w+ \(shop\): Prices in cents/);
  r = await call('hub_search', { query: 'cents' }, 'grok');
  assert.match(r.text, /\[decision\] Prices in cents/);
  r = await call('hub_handoff', { summary: 'half the cart', next: 'totals', task: 'SHO-0001' });
  assert.match(r.text, /Handoff saved for shop/);
  r = await call('hub_task_review', { id: 'SHO-0001', verdict: 'fail' }, 'grok');
  assert.equal(r.isError, true);
  assert.match(r.text, /Say what must change/);
  const events = await h.taskEvents('SHO-0001');
  assert.deepEqual(events.map((e) => `${e.agent}:${e.action}`).slice(0, 3), ['codex:created', 'codex:claimed', 'codex:phase']);
});

test('knowledge base: an entry for each AI tool, with plans and account; re-running updates in place', { skip }, async () => {
  const h = hub();
  const out = [];
  const ctx = { getHub: () => h, print: (s) => out.push(s), cwd: os.tmpdir(), now };
  const cli = async (...a) => { out.length = 0; await run(a, ctx); return out.join('\n'); };
  let text = await cli('kb', 'agents');
  assert.equal((text.match(/: added/g) || []).length, 5);
  assert.match(text, /AI agent: Claude Code \(claude\): added/);
  text = await cli('kb', 'agents');
  assert.equal((text.match(/already up to date/g) || []).length, 5, 'running again changes nothing');

  text = await cli('kb', 'agents', '--plan', 'claude=Pro', '--plan', 'codex=ChatGPT Plus', '--account', 'someone@example.com');
  assert.equal((text.match(/updated \(old version kept\)/g) || []).length, 5, 'account applies to all five');
  const notes = await h.listNotes({ type: 'reference', limit: 50 });
  const claude = notes.find((n) => n.key === 'agent-profile:claude');
  assert.equal(claude.project, null, 'for every project');
  assert.match(claude.body, /## Plan and account\n- Plan: \*\*Pro\*\*\. Usage limits depend on it[\s\S]*- Signed in as: someone@example\.com/);
  assert.equal(claude.version, 2);
  assert.deepEqual(claude.tags, ['ai-agent', 'agent-hub', 'claude']);
  assert.equal(notes.filter((n) => n.key?.startsWith('agent-profile:')).length, 5, 'no duplicates');
  const grok = notes.find((n) => n.key === 'agent-profile:grok');
  assert.match(grok.body, /Signed in as: someone@example\.com/);
  assert.doesNotMatch(grok.body, /- Plan:/);

  await assert.rejects(cli('kb', 'agents', '--plan', 'claude'), /name=plan/);
  await assert.rejects(cli('kb', 'agents', '--plan', 'bard=Pro'), /Unknown AI "bard"/);
  assert.ok((await h.searchNotes('Muse Code')).some((n) => n.key === 'agent-profile:muse'));
  text = await cli('agents');
  assert.match(text, /^claude {6} hasn't used the hub yet {2}\[Pro\]$/m);
  assert.match(text, /^codex .*\[ChatGPT Plus\]$/m);
  assert.match(text, /^muse {8} hasn't used the hub yet$/m);
});
