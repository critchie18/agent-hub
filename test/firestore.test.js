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
  assert.match(await cli('agents'), /claude {3}OUT of usage until .* - weekly cap/);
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
  assert.deepEqual(r.warnings, [], 'different AIs developed and reviewed it');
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
