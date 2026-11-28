import crypto from 'node:crypto';
import { HubError } from './errors.js';
import { toDate } from './time.js';

export const COLLECTIONS = {
  tasks: 'tasks',
  handoffs: 'handoffs',
  notes: 'notes',
  agents: 'agents',
  projects: 'projects',
  meta: 'meta',
};

export const DEFAULT_STALE_HOURS = 6;
const OPEN = ['todo', 'claimed'];
const ID_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (0/o, 1/l/i)
const ALREADY_EXISTS = 6; // gRPC status code

export function newId(prefix) {
  const bytes = crypto.randomBytes(5);
  let s = '';
  for (const b of bytes) s += ID_CHARS[b % ID_CHARS.length];
  return `${prefix}-${s}`;
}

/** Lowercase, trimmed, spaces -> dashes. Empty -> throws. */
export function normalizeName(name, what = 'name') {
  const n = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_/\\]+/g, '-')
    .replace(/[^a-z0-9.-]/g, '')
    .replace(/^-+|-+$/g, '');
  if (!n) throw new HubError(`Missing ${what}.`);
  return n;
}

const STOPWORDS = new Set(
  'a an and are as at be by for from has have in is it its of on or that the this to was were will with'.split(' ')
);

/** Search words for a note. */
export function tokenize(text) {
  const words = String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  return [...new Set(words)];
}

function fromDoc(doc) {
  const d = doc.data();
  const out = { id: doc.id, ...d };
  for (const k of ['createdAt', 'updatedAt', 'claimedAt', 'doneAt', 'until', 'lastSeen']) {
    if (k in out) out[k] = toDate(out[k]);
  }
  if (out.lastHandoff) out.lastHandoff = { ...out.lastHandoff, at: toDate(out.lastHandoff.at) };
  return out;
}

/** Order open tasks: your own claimed task first, then priority, then half-done (handed-off) work, then oldest. */
export function compareTasks(a, b) {
  const pa = a.priority ?? 2;
  const pb = b.priority ?? 2;
  if (pa !== pb) return pa - pb;
  const ha = a.lastHandoff ? 0 : 1;
  const hb = b.lastHandoff ? 0 : 1;
  if (ha !== hb) return ha - hb;
  return (toDate(a.createdAt)?.getTime() ?? 0) - (toDate(b.createdAt)?.getTime() ?? 0);
}

export class Hub {
  /**
   * @param {FirebaseFirestore.Firestore} db
   * @param {{ now?: () => Date, staleHours?: number }} [opts]
   */
  constructor(db, { now = () => new Date(), staleHours = DEFAULT_STALE_HOURS } = {}) {
    this.db = db;
    this.now = now;
    this.staleMs = staleHours * 3600e3;
  }

  col(name) {
    return this.db.collection(COLLECTIONS[name]);
  }

  isStale(task, now = this.now()) {
    if (task.status !== 'claimed') return false;
    const at = toDate(task.claimedAt);
    return !at || now.getTime() - at.getTime() > this.staleMs;
  }

  async createWithShortId(colName, prefix, data) {
    for (let i = 0; i < 6; i++) {
      const id = newId(prefix);
      try {
        await this.col(colName).doc(id).create(data);
        return id;
      } catch (e) {
        if (e.code === ALREADY_EXISTS) continue;
        throw e;
      }
    }
    throw new HubError('Could not create a unique id; please try again.');
  }

  // ---------- connection ----------

  async ping() {
    const ref = this.col('meta').doc('ping');
    const at = this.now();
    await ref.set({ at });
    const snap = await ref.get();
    return snap.exists;
  }

  // ---------- tasks ----------

  async addTask({ title, details = '', project, priority = 2, agent = null }) {
    title = String(title || '').trim();
    if (!title) throw new HubError('A task needs a title, e.g. hub add "Write the login page".');
    priority = Number(priority);
    if (![1, 2, 3].includes(priority)) throw new HubError('Priority must be 1 (high), 2 (normal) or 3 (low).');
    project = normalizeName(project, 'project');
    const now = this.now();
    const data = {
      title,
      details: String(details || ''),
      project,
      priority,
      status: 'todo',
      createdBy: agent,
      createdAt: now,
      updatedAt: now,
      claimedBy: null,
      claimedAt: null,
    };
    const id = await this.createWithShortId('tasks', 't', data);
    await this.touchProject(project);
    return { id, ...data };
  }

  async getTask(id) {
    const snap = await this.col('tasks').doc(String(id).trim()).get();
    if (!snap.exists) throw new HubError(`There's no task "${id}". Run hub tasks to see the list.`);
    return fromDoc(snap);
  }

  /** All open (todo + claimed) tasks, optionally for one project, sorted. */
  async openTasks(project) {
    const snap = await this.col('tasks').where('status', 'in', OPEN).get();
    let tasks = snap.docs.map(fromDoc);
    if (project) tasks = tasks.filter((t) => t.project === project);
    return tasks.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'claimed' ? -1 : 1;
      return compareTasks(a, b);
    });
  }

  async doneTasks({ project, limit = 20 } = {}) {
    const snap = await this.col('tasks').orderBy('doneAt', 'desc').limit(project ? 300 : limit).get();
    let tasks = snap.docs.map(fromDoc).filter((t) => t.status === 'done');
    if (project) tasks = tasks.filter((t) => t.project === project);
    return tasks.slice(0, limit);
  }

  /** Picks what `agent` should work on next from a list of open tasks. */
  pickNext(tasks, agent, project, now = this.now()) {
    const inScope = project ? tasks.filter((t) => t.project === project) : tasks;
    const mine = inScope.filter((t) => t.status === 'claimed' && t.claimedBy === agent).sort(compareTasks);
    if (mine.length) return mine[0];
    const available = inScope.filter((t) => t.status === 'todo' || this.isStale(t, now)).sort(compareTasks);
    return available[0] || null;
  }

  /**
   * Claims a task for `agent` (safe if two agents try at once).
   * With no taskId: resumes the agent's own task, else takes the next available one.
   * Returns the task, or null if there's nothing to do.
   */
  async claim({ agent, project, taskId, force = false }) {
    agent = normalizeName(agent, 'agent name');
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      let ref;
      let task;
      if (taskId) {
        ref = this.col('tasks').doc(String(taskId).trim());
        const snap = await tx.get(ref);
        if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
        task = fromDoc(snap);
        if (task.status === 'done') throw new HubError(`Task ${task.id} is already done.`);
        if (task.status === 'claimed' && task.claimedBy !== agent && !this.isStale(task, now) && !force) {
          throw new HubError(
            `Task ${task.id} is being worked on by ${task.claimedBy} (claimed ${task.claimedAt?.toISOString()}).\n` +
              'Pick another task, or add --force if you are sure that agent has stopped.'
          );
        }
      } else {
        const snap = await tx.get(this.col('tasks').where('status', 'in', OPEN));
        task = this.pickNext(snap.docs.map(fromDoc), agent, project, now);
        if (!task) return null;
        ref = this.col('tasks').doc(task.id);
      }
      const resumed = task.status === 'claimed' && task.claimedBy === agent;
      const tookOverFrom = task.status === 'claimed' && task.claimedBy !== agent ? task.claimedBy : null;
      const update = resumed
        ? { updatedAt: now }
        : { status: 'claimed', claimedBy: agent, claimedAt: now, updatedAt: now };
      tx.update(ref, update);
      return { ...task, ...update, resumed, tookOverFrom };
    });
  }

  async done({ taskId, agent, summary = '' }) {
    agent = normalizeName(agent, 'agent name');
    if (!taskId) throw new HubError('Which task? e.g. hub done t-abc12 --agent claude --summary "..."');
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId).trim());
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}".`);
      const task = fromDoc(snap);
      if (task.status === 'done') throw new HubError(`Task ${task.id} was already marked done by ${task.doneBy}.`);
      const update = { status: 'done', doneBy: agent, doneAt: now, summary: String(summary || ''), updatedAt: now };
      tx.update(ref, update);
      return { ...task, ...update };
    });
  }

  /** Puts a claimed task back so another agent can take it. */
  async release({ taskId, agent }) {
    agent = normalizeName(agent, 'agent name');
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId).trim());
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}".`);
      const task = fromDoc(snap);
      if (task.status !== 'claimed') throw new HubError(`Task ${task.id} isn't claimed (it's ${task.status}).`);
      const update = { status: 'todo', claimedBy: null, claimedAt: null, updatedAt: now };
      tx.update(ref, update);
      return { ...task, ...update, releasedBy: agent };
    });
  }

  // ---------- handoffs ----------

  /**
   * Records where `agent` left off. Any tasks it still has claimed in the project
   * (or the one given) go back to the queue, carrying the handoff so the next agent continues them first.
   */
  async handoff({ agent, project, summary, next = '', taskId = null, files = [] }) {
    agent = normalizeName(agent, 'agent name');
    project = normalizeName(project, 'project');
    summary = String(summary || '').trim();
    if (!summary) throw new HubError('A handoff needs a summary: --summary "what you did".');
    const now = this.now();
    const entry = { agent, summary, next: String(next || ''), at: now };
    const handoffRef = this.col('handoffs').doc();
    const projectRef = this.col('projects').doc(project);

    const released = await this.db.runTransaction(async (tx) => {
      let taskDocs;
      if (taskId) {
        const snap = await tx.get(this.col('tasks').doc(String(taskId).trim()));
        if (!snap.exists) throw new HubError(`There's no task "${taskId}".`);
        taskDocs = [snap];
      } else {
        const snap = await tx.get(this.col('tasks').where('claimedBy', '==', agent));
        taskDocs = snap.docs.filter((d) => d.data().project === project && d.data().status === 'claimed');
      }
      const out = [];
      for (const doc of taskDocs) {
        const t = fromDoc(doc);
        const update = { lastHandoff: entry, updatedAt: now };
        if (t.status === 'claimed') Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null });
        tx.update(doc.ref, update);
        out.push({ id: t.id, title: t.title, status: update.status || t.status });
      }
      tx.create(handoffRef, {
        ...entry,
        project,
        createdAt: now,
        taskIds: out.map((t) => t.id),
        files: files.filter(Boolean),
      });
      tx.set(projectRef, { name: project, lastHandoff: { ...entry, taskIds: out.map((t) => t.id) }, updatedAt: now }, { merge: true });
      return out;
    });
    return { id: handoffRef.id, ...entry, project, released };
  }

  async handoffHistory({ project, limit = 10 }) {
    const snap = await this.col('handoffs').orderBy('createdAt', 'desc').limit(project ? 300 : limit).get();
    let list = snap.docs.map(fromDoc);
    if (project) list = list.filter((h) => h.project === project);
    return list.slice(0, limit).map((h) => ({ ...h, at: toDate(h.at) }));
  }

  async getProject(project) {
    const snap = await this.col('projects').doc(project).get();
    return snap.exists ? fromDoc(snap) : null;
  }

  async touchProject(project) {
    await this.col('projects').doc(project).set({ name: project, updatedAt: this.now() }, { merge: true });
  }

  // ---------- notes ----------

  async addNote({ title, body = '', tags = [], source = '', project = null, agent = null }) {
    title = String(title || '').trim();
    if (!title) throw new HubError('A note needs a title, e.g. hub note "Competitor pricing" --body "...".');
    tags = tags.map((t) => normalizeName(t, 'tag'));
    const now = this.now();
    const data = {
      title,
      body: String(body || ''),
      tags,
      source: String(source || ''),
      project,
      agent,
      createdAt: now,
      keywords: tokenize(`${title} ${body} ${tags.join(' ')}`).slice(0, 300),
    };
    const id = await this.createWithShortId('notes', 'n', data);
    return { id, ...data };
  }

  async getNote(id) {
    const snap = await this.col('notes').doc(String(id).trim()).get();
    if (!snap.exists) throw new HubError(`There's no note "${id}".`);
    return fromDoc(snap);
  }

  async recentNotes({ project, limit = 10 } = {}) {
    const snap = await this.col('notes').orderBy('createdAt', 'desc').limit(project ? 300 : limit).get();
    let list = snap.docs.map(fromDoc);
    if (project) list = list.filter((n) => n.project === project);
    return list.slice(0, limit);
  }

  /** Finds notes sharing words with the query, best matches first. */
  async searchNotes(query, { project, limit = 10 } = {}) {
    const words = tokenize(query).slice(0, 30);
    if (!words.length) return this.recentNotes({ project, limit });
    const snap = await this.col('notes').where('keywords', 'array-contains-any', words).get();
    const phrase = String(query).trim().toLowerCase();
    let list = snap.docs.map(fromDoc).map((n) => {
      const kw = new Set(n.keywords || []);
      let score = words.filter((w) => kw.has(w)).length;
      if (n.title.toLowerCase().includes(phrase)) score += 3;
      if (words.some((w) => n.tags?.includes(w))) score += 1;
      return { ...n, score };
    });
    if (project) list = list.filter((n) => n.project === project);
    list.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
    return list.slice(0, limit);
  }

  // ---------- agents / usage ----------

  async setOut({ agent, until = null, note = '' }) {
    agent = normalizeName(agent, 'agent name');
    const data = { name: agent, status: 'out', until, note: String(note || ''), updatedAt: this.now() };
    await this.col('agents').doc(agent).set(data, { merge: true });
    return data;
  }

  async setBack({ agent }) {
    agent = normalizeName(agent, 'agent name');
    const data = { name: agent, status: 'available', until: null, note: '', updatedAt: this.now() };
    await this.col('agents').doc(agent).set(data, { merge: true });
    return data;
  }

  /** Called when an agent starts: it evidently has usage, so mark it available. */
  async touchAgent(agent) {
    agent = normalizeName(agent, 'agent name');
    const now = this.now();
    await this.col('agents').doc(agent).set(
      { name: agent, status: 'available', until: null, note: '', lastSeen: now, updatedAt: now },
      { merge: true }
    );
  }

  async agents() {
    const now = this.now();
    const snap = await this.col('agents').get();
    return snap.docs
      .map(fromDoc)
      .map((a) => {
        const expired = a.status === 'out' && a.until && a.until <= now;
        return expired ? { ...a, status: 'available', note: '', expired: true } : a;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------- overview ----------

  async status(project) {
    const now = this.now();
    const [agents, open, proj] = await Promise.all([this.agents(), this.openTasks(), this.getProject(project)]);
    const here = open.filter((t) => t.project === project);
    const otherProjects = {};
    for (const t of open) if (t.project !== project) otherProjects[t.project] = (otherProjects[t.project] || 0) + 1;
    return {
      project,
      agents,
      lastHandoff: proj?.lastHandoff ? { ...proj.lastHandoff, at: toDate(proj.lastHandoff.at) } : null,
      claimed: here.filter((t) => t.status === 'claimed').map((t) => ({ ...t, stale: this.isStale(t, now) })),
      todo: here.filter((t) => t.status === 'todo'),
      otherProjects,
    };
  }

  /** What an agent runs first: marks itself available, claims/resumes work, and returns the overview. */
  async start({ agent, project }) {
    agent = normalizeName(agent, 'agent name');
    await this.touchAgent(agent);
    const task = await this.claim({ agent, project });
    const overview = await this.status(project);
    return { agent, task, ...overview };
  }
}
