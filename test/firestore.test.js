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

  assert.match(await cli('add', 'Write', 'docs', '--details', 'README first', '--priority', '1'), /^Added t-\w{5} to demo: Write docs/);
  const started = await cli('start', '--agent', 'claude');
  assert.match(started, /Your task \(claude\):\n {2}t-\w{5} {2}Write docs\n {4}README first/);
  const id = started.match(/(t-\w{5}) {2}Write docs/)[1];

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
