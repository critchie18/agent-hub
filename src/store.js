import os from 'node:os';
import crypto from 'node:crypto';
import { FieldPath, FieldValue } from 'firebase-admin/firestore';
import { HubError } from './errors.js';
import { toDate } from './time.js';
import { isLive } from './runs.js';
import { procStartOf } from './jobs.js';
import { readConfig, reviewLimits } from './config.js';
import { DEFAULT_HOLD_MINUTES } from './usage-limit.js';
import { agentKindsSettings, jobKindOf, kindRefusal } from './agent-kinds.js';
import { checkLocalPaths, localPathSettings } from './local-paths.js';
import { guardFields, safeGuardSettings, scrubText } from './guard.js';
import { SHARED_SETTINGS_DOC, mergeShared } from './shared-settings.js';
import { queuedShaMap } from './review-runs.js';
import {
  FORCED_WORKFLOW,
  ciRefusal,
  ciSummary,
  forcedTopic,
  NO_WORKFLOW,
  effectiveSteps,
  formatSteps,
  isMoveUp,
  workflowChange,
  normalizeStep,
  resolveWorkflow,
  safeWorkflowSettings,
  skipRefusal,
  stepDestination,
  stepLabel,
  workflowLabel,
} from './task-workflows.js';
import {
  builderOf,
  builderVendorOf,
  workVendorsOf,
  cloudBuildInfo,
  countCiFailures,
  crossVendorCheck,
  emptyTaskMetrics,
  evaluateGithubPrReview,
  githubReviewSatisfiesGate,
  isCloudBuildTask,
  nextPhaseForTask,
  prLinks,
  recordTaskMetrics,
  safePilotSettings,
  safeReviewSettings,
  safePhaseSettings,
  safeRouteSettings,
  startingPhaseForTask,
  taskSize,
  vendorOf,
} from './workflow.js';

export const COLLECTIONS = {
  tasks: 'tasks',
  handoffs: 'handoffs',
  notes: 'notes',
  agents: 'agents',
  projects: 'projects',
  projectKeys: 'projectKeys',
  meta: 'meta',
  settings: 'settings',
  settingChanges: 'settingChanges',
  outages: 'outages', // GH-52: what a computer can't reach (see src/outages.js)
  reports: 'reports', // GH-353: one record per monthly report filed (see src/reports.js)
};

export const TASK_KINDS = ['triage', 'research'];

/** A task's life cycle. Tasks can skip phases and go back; every move is logged. */
export const PHASES = ['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy', 'done', 'cancelled'];
/** The role an AI plays while working on a task in each phase (can be overridden with --role). */
export const PHASE_ROLES = {
  triage: 'triager', planning: 'planner', spec: 'spec-writer', design: 'designer', dev: 'developer', test: 'tester', review: 'reviewer',
  runbook: 'runbook-writer', deploy: 'deployer', done: 'closer', cancelled: 'closer',
};
/** Review verdicts: pass; pass with changes (fix these, no second review needed); fail (redo, then review again). */
export const VERDICTS = ['pass', 'changes', 'fail'];
/** Phases whose work another AI reviews before the task moves on (dev is reviewed in the review phase). */
/**
 * Every phase's work is reviewed by a different AI (the review phase is the review of the dev work).
 * GH-350: test is checked by the automatic tests (CI) and by the code review that follows it.
 */
export const GATED = ['triage', 'planning', 'spec', 'design', 'dev', 'runbook', 'deploy'];
const CLOSED_PHASES = ['done', 'cancelled'];
/** Code, its tests and its review: moves among these never need a review first (GH-350). */
const CODE_PHASES = ['dev', 'test', 'review'];

/** The work a review in this phase looks at: in the review phase, that's the dev work. */
export function reviewedPhase(phase) {
  return phase === 'review' ? 'dev' : phase;
}

/**
 * GH-355: a review that ended early waits to retry with the AI that started it, unless that AI is
 * out of usage or its review breaker is open (Codex review of PR 387: the same exception takeRun
 * makes, so the replacement reviewer the hub starts can also claim the task).
 */
export function retryHeldFor(task, agent, out = new Set(), breakers = new Set()) {
  const first = task?.reviewRetry?.agent;
  return Boolean(first && first !== agent && !out.has(first) && !breakers.has(first));
}

export function reviewWork(task) {
  const work = task.review?.phase || reviewedPhase(phaseOf(task));
  const author = task.review?.author || task.workedBy?.[work] || (work === 'dev' ? builderOf(task) : null) || null;
  const authorVendor = task.review?.authorVendor
    || (work === 'dev' ? builderVendorOf(task) : (author ? vendorOf(author) : null))
    || null;
  // Other companies whose models did this work too (Antigravity on its plan's Claude models).
  const authorVendors = workVendorsOf(task, work);
  return { work, author, authorVendor, authorVendors };
}

/**
 * The company a review by `agent` counts as: the company of the model its job runs on (run.vendor,
 * set when dispatch starts it on another company's model), else the AI's own.
 */
export function reviewerVendorOf(task, agent) {
  const run = task?.run;
  return (run?.agent === agent && run.vendor) ? String(run.vendor).trim().toLowerCase() : vendorOf(agent);
}

/**
 * Whether a project's review gates are on (AH-0167). They are on unless a person turned them off
 * with hub task gates off, which records who did. An older "off" with no record of who turned it
 * off (anyone could, before) counts as on.
 */
export function gatesEnabled(project) {
  return !(project && project.gates === false && project.gatesOffBy);
}

export function preferredReviewer({ work, author }, reviewers, out, kinds = null) {
  const chosen = reviewers?.[work];
  // AH-0191: an AI whose agents.<ai>.kinds leaves out review is never the chosen reviewer.
  if (kinds && kindRefusal(chosen, 'review', kinds)) return null;
  return chosen && chosen !== author && !out.has(chosen) ? chosen : null;
}

/**
 * The phase whose review is missing if the task moves to `to`, or null if the move is fine.
 * Going back, cancelling, or moving between dev, test and review never needs a review first: the
 * review step is the review of the code (GH-350: test sits between them).
 * When review.acceptGithubReview is enabled in `config`, a qualifying cross-vendor review on the
 * task's linked GitHub PR (approved or merged) satisfies the dev review gate.
 */
export function gateFor(task, to, config = null) {
  const from = phaseOf(task);
  // Triage and research in planning make notes, not code: no review gate there. Every later
  // phase's work is reviewed like any other (AH-0167).
  if (TASK_KINDS.includes(task.kind) && from === 'planning' && !['pr', 'spec', 'runbook', 'deploy'].some((kind) => task.links?.[kind])) return null;
  if (CLOSED_PHASES.includes(from) || to === 'cancelled' || to === from) return null;
  if (PHASES.indexOf(to) < PHASES.indexOf(from)) return null;
  // Leaving test past review needs the code review, as leaving dev does.
  const work = from === 'test' ? 'dev' : reviewedPhase(from);
  if (!GATED.includes(work)) return null;
  if (CODE_PHASES.includes(from) && CODE_PHASES.includes(to)) return null;
  const r = task.reviews?.[work];
  if (r && (r.verdict === 'pass' || r.verdict === 'changes')) return null;
  if (work === 'dev' && githubReviewSatisfiesGate(task, config)) return null;
  return work;
}

/** Kinds of knowledge-base entries. */
export const NOTE_TYPES = ['note', 'decision', 'fact', 'howto', 'gotcha', 'runbook', 'reference', 'finding', 'question'];
/** How sure we are of a fact (or any entry): confirmed (checked), proposed (believed, not checked), unknown. */
export const CONFIDENCE = ['confirmed', 'proposed', 'unknown'];
/** Lifecycle of the entry types that have one; the first is the default. */
export const NOTE_STATUSES = {
  decision: ['active', 'amended', 'reversed', 'expired'],
  finding: ['open', 'fixed', 'wontfix'],
  question: ['open', 'answered'],
};
export const SEVERITIES = ['high', 'medium', 'low'];

function checkChoice(value, choices, what) {
  if (value == null || value === '') return null;
  const v = String(value).trim().toLowerCase();
  if (!choices.includes(v)) throw new HubError(`Unknown ${what} "${value}". Choose: ${choices.join(', ')}.`);
  return v;
}

/** One piece of evidence: how it was found out (tested, read-code, docs, observed, told...) and what showed it. */
function evidenceEntry(detail, method, agent, at) {
  detail = String(detail || '').trim();
  if (!detail) return null;
  return { method: method ? normalizeName(method, 'evidence method') : 'observed', detail, agent: agent || 'user', at };
}

/** Short project code for task IDs: "agent-hub" -> "AH", "website" -> "WEB". */
export function projectKey(project) {
  const words = String(project).toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
  let key = words.length >= 2 ? words.map((w) => w[0]).join('').slice(0, 4) : (words[0] || 'P').slice(0, 3);
  if (!/^[A-Z]/.test(key)) key = `P${key}`;
  return key;
}

/** True when the older phases.bySize setting lists this task size. */
function phasesBySizeHas(config, size) {
  return Object.hasOwn(safePhaseSettings(config).bySize, String(size).toLowerCase());
}

export function phaseOf(task) {
  if (task.phase) return task.phase;
  return task.status === 'done' ? 'done' : 'dev'; // tasks from before phases existed
}

function checkPriority(priority) {
  priority = typeof priority === 'number' || (typeof priority === 'string' && priority.trim()) ? Number(priority) : NaN;
  if (![0, 1, 2, 3].includes(priority)) throw new HubError('Priority must be 0 (critical), 1 (high), 2 (normal) or 3 (low).');
  return priority;
}

function checkPhase(phase) {
  const p = String(phase || '').trim().toLowerCase();
  if (!PHASES.includes(p)) throw new HubError(`Unknown phase "${phase}". Phases: ${PHASES.join(', ')}.`);
  return p;
}

export const DEFAULT_STALE_HOURS = 6;
const OPEN = ['todo', 'claimed'];
const ID_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (0/o, 1/l/i)
const ALREADY_EXISTS = 6; // gRPC status code
let EVENT_SEQ = 0;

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

export function fromDoc(doc) {
  const d = doc.data();
  const out = { id: doc.id, ...d };
  for (const k of ['createdAt', 'updatedAt', 'claimedAt', 'doneAt', 'until', 'outSince', 'lastSeen', 'at', 'editedAt', 'approvedAt', 'deployApprovedAt']) {
    if (k in out) out[k] = toDate(out[k]);
  }
  if (out.lastHandoff) out.lastHandoff = { ...out.lastHandoff, at: toDate(out.lastHandoff.at) };
  if (out.run) out.run = { ...out.run, startedAt: toDate(out.run.startedAt) };
  if (out.runFailures) out.runFailures = { ...out.runFailures, at: toDate(out.runFailures.at) };
  if (out.reviewQueue) out.reviewQueue = { ...out.reviewQueue, at: toDate(out.reviewQueue.at) };
  if (out.reviewDropped) out.reviewDropped = { ...out.reviewDropped, at: toDate(out.reviewDropped.at) };
  if (out.reviewNotice) out.reviewNotice = { ...out.reviewNotice, at: toDate(out.reviewNotice.at) };
  if (out.reviewRetry) out.reviewRetry = { ...out.reviewRetry, at: toDate(out.reviewRetry.at) };
  if (out.pendingReviewPost) {
    out.pendingReviewPost = {
      ...out.pendingReviewPost,
      at: toDate(out.pendingReviewPost.at),
      ...(out.pendingReviewPost.postingAt ? { postingAt: toDate(out.pendingReviewPost.postingAt) } : {}),
    };
  }
  return out;
}

/** Why a task needs a person's approval before the hub works on it, or null. */
export function approvalReason(task) {
  if (task.githubNeedsApproval === 'comment') return 'new comment from GitHub';
  if (task.githubNeedsApproval === 'reopened') return 'reopened on GitHub';
  if (task.githubNeedsApproval || (task.createdBy === 'github' && !task.approvedBy)) return 'came from GitHub';
  return null;
}

/** True when a task has unapproved content from GitHub and must wait for a person. */
export function needsApproval(task) {
  return Boolean(approvalReason(task));
}

/** True when a task is ready to deploy (not awaiting a deploy review) and a person hasn't approved deploying it. */
export function needsDeployApproval(task) {
  return phaseOf(task) === 'deploy' && !task.review && !task.deployApprovedBy;
}

function requireApprovals(task, { allowDeployReview = false, recordingDeploy = false } = {}) {
  const reason = approvalReason(task);
  if (reason) throw new HubError(`Task ${task.id} needs your approval (${reason}). Run hub task approve ${task.id}.`);
  if ((recordingDeploy || phaseOf(task) === 'deploy') && !task.deployApprovedBy && !(allowDeployReview && task.review)) {
    throw new HubError(`Task ${task.id} needs deploy approval. Run hub task approve ${task.id} deploy.`);
  }
}

// Only GitHub sync can apply the issue's external close/reopen without task approval.
const GITHUB_ISSUE_STATE = Symbol('GitHub issue state');

/** Fields that end a run lease and its failure count: any step that moves a task on clears them (AH-0013). */
/** Whether a review note names every commit a PR copy pinned (12 or more hex characters, any case; AH-0190). */
export function noteNamesCommits(note, shas) {
  const found = String(note || '').toLowerCase().match(/[0-9a-f]{12,40}/g) || [];
  return shas.every((sha) => found.some((h) => sha.toLowerCase().startsWith(h)));
}

/** True when a queued CLI/MCP `hub ask` immediate-run grant still applies to this task's initial work step. */
export function hasAskRunGrant(task) {
  if (!task?.askRun || typeof task.askRun !== 'object') return false;
  const ph = phaseOf(task);
  if (CLOSED_PHASES.includes(ph) || ph === 'review' || task.review || task.returnedTo) return false;
  return task.askRun.phase === ph;
}

function initialReviewQueue(task, queuedPrs, now) {
  if (Array.isArray(queuedPrs) && queuedPrs.length) {
    const prs = queuedPrs.filter((p) => p?.url && p?.sha).map(({ url, repo, number, sha }) => ({ url, repo, number, sha }));
    return prs.length ? { prs, at: now } : null;
  }
  const links = prLinks(task);
  if (!links.length) return null;
  const map = queuedShaMap(task, links);
  if (!map.size) return null;
  const prs = links.map((l) => ({ url: l.url, repo: l.repo, number: l.number, sha: map.get(l.url) || null })).filter((p) => p.sha);
  return prs.length ? { prs, at: now } : null;
}

const END_RUN = { run: null, runFailures: null };
export function taskStopReason(task, limits = {}) {
  // GH-350: a passed code review waits for the automatic tests, then moves on by itself.
  if (task.ciHold) return `its review passed; it moves on to ${task.ciHold.next} by itself once the automatic tests (CI) on its pull request pass (hub task ci ${task.id})`;
  // GH-355: a queued review dropped because its PR was merged, closed, or already reviewed at that commit.
  if (task.reviewDropped?.reason) return task.reviewDropped.reason;
  // GH-355: a review verdict whose PR comment post failed past its retry limit.
  const postCap = limits.reviewFailedRuns ?? ((limits.reviewRetries ?? 1) + 1);
  if (task.pendingReviewPost && (task.pendingReviewPost.attempts || 0) >= postCap) {
    const p = task.pendingReviewPost;
    const prLabel = p.prs?.[0]?.url || 'its pull request';
    return `${p.by}'s review verdict couldn't be posted to ${prLabel} after ${p.attempts} ${p.attempts === 1 ? 'try' : 'tries'}${p.error ? ` (${p.error})` : ''}; the review stays open until it posts`;
  }
  const failed = task.runFailures;
  const maxFailed = failed?.kind === 'review'
    ? (limits.reviewFailedRuns ?? limits.failedRuns ?? 2)
    : (limits.failedRuns ?? 2);
  if ((failed?.count || 0) >= maxFailed) {
    return `${failed.count} jobs in a row ended without moving it on (last: ${failed.lastAgent}${failed.why ? `, ${failed.why}` : ''}); it waits until someone touches it`;
  }
  const capped = Object.entries(task.failCount || {}).find(([, count]) => count >= (limits.failVerdicts ?? 3));
  return capped ? `its ${capped[0]} work failed review ${capped[1]} times; the user was asked what to do` : null;
}

export function reviewBreakerReason(agent, breaker) {
  return `${agent} review jobs stopped after failures on ${breaker.tasks.length} consecutive distinct tasks (last: ${breaker.lastTask}, ${breaker.why || 'no verdict'}). Clear with hub review-reset ${agent}`;
}

function sameRun(current, expected) {
  if (!current || !expected) return false;
  if (current.id || expected.id) {
    return Boolean(current.id && expected.id && current.id === expected.id);
  }
  return current.agent === expected.agent && current.kind === expected.kind
    && current.computer === expected.computer
    && current.startedAt?.getTime() === toDate(expected.startedAt)?.getTime();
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
  constructor(db, { now = () => new Date(), staleHours = DEFAULT_STALE_HOURS, guard = null, config = null } = {}) {
    this.db = db;
    this.now = now;
    this.staleMs = staleHours * 3600e3;
    this.guardConfig = guard;
    this.config = config;
  }

  effectiveConfig(override) {
    return override !== undefined ? override : (this.config ?? readConfig());
  }

  /**
   * AH-0115: checks text about to be stored (and mirrored to GitHub) for secrets and hidden text.
   * fields: [{ key, where, text }]. Returns { values, notes }; throws when the guard refuses.
   */
  guardText(fields, { mayRefuse = true } = {}) {
    // A malformed setting falls back to the defaults (refuse), never to a weaker check; hub config list shows it.
    return guardFields(fields, this.guardConfig ?? safeGuardSettings(readConfig()), { mayRefuse });
  }

  col(name) {
    return this.db.collection(COLLECTIONS[name]);
  }

  /** One dispatcher at a time per computer, including interactive commands and daemon ticks. */
  async takeDispatchLock(computer, alive) {
    const key = crypto.createHash('sha256').update(computer).digest('hex');
    const ref = this.col('meta').doc(`dispatch-${key}`);
    const token = crypto.randomUUID();
    const acquired = await this.db.runTransaction(async (tx) => {
      const lock = (await tx.get(ref)).data();
      if (lock && alive(lock.pid)) return false;
      tx.set(ref, { pid: process.pid, token });
      return true;
    });
    if (!acquired) return null;
    return () => this.db.runTransaction(async (tx) => {
      if ((await tx.get(ref)).data()?.token === token) tx.delete(ref);
    });
  }

  // ---------- live views (for the daemon) ----------

  /**
   * The daemon runs a pass every minute. Reading every open task, project and agent on each pass
   * costs about (open tasks + projects + agents) x 1,440 database reads a day, which passes
   * Firestore's free 50,000 reads a day at around 18 open tasks. A long-running process calls this
   * instead: Firestore then sends only the documents that change, one read each, and openTasks,
   * getProject, agents, outAgents and agentOrder answer from these views. A view is used only after
   * its first snapshot and while it has no error; otherwise those reads go to the database as
   * before. Writes always go to the database, in transactions that re-check the document, so a
   * view that is a moment behind can't start a job twice. Each view is started again every
   * refreshMs, or at once after an error, so a view that stopped hearing changes can't linger.
   * Waits up to timeoutMs for the first snapshots; returns true if every view is ready.
   */
  async startLiveViews({ timeoutMs = 10_000, refreshMs = 6 * 3600e3, clock = Date.now } = {}) {
    const views = (this.views ??= {});
    const watch = (name, ref, docsOf) => {
      const current = views[name];
      if (current && !current.error && clock() - current.startedAt < refreshMs) return current.first;
      current?.stop();
      const view = { docs: null, error: null, startedAt: clock(), stop: () => {} };
      view.first = new Promise((resolve) => {
        view.stop = ref.onSnapshot((snap) => {
          view.docs = docsOf(snap);
          resolve(true);
        }, (error) => {
          view.error = error;
          view.docs = null;
          resolve(false);
        });
      });
      views[name] = view;
      return view.first;
    };
    const ready = Promise.all([
      watch('openTasks', this.col('tasks').where('status', 'in', OPEN), (snap) => snap.docs),
      watch('projects', this.col('projects'), (snap) => snap.docs),
      watch('agents', this.col('agents'), (snap) => snap.docs),
      watch('accounts', this.col('meta').doc('accounts'), (snap) => (snap.exists ? [snap] : [])),
    ]).then((all) => all.every(Boolean));
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    try {
      return await Promise.race([ready, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  stopLiveViews() {
    for (const view of Object.values(this.views || {})) view.stop();
    this.views = {};
  }

  /** A live view's documents, or null when this process has no ready view by that name. */
  liveDocs(name) {
    const view = this.views?.[name];
    return view && !view.error && view.docs ? view.docs : null;
  }

  /** Is this run lease live (see runs.js)? */
  liveRun(run, now = this.now(), opts = {}) {
    if (!isLive(run, { now: now.getTime(), staleMs: this.staleMs, ...opts })) return false;
    if (!run.procStart || opts.alive || (run.computer && run.computer !== (opts.computer || os.hostname()))) return true;
    const actual = procStartOf(run.pid);
    return !actual || actual === run.procStart;
  }

  /**
   * Takes a run lease on a task for the job about to start: only if no other live lease is on it and
   * it's still in the state dispatch saw (status and phase). Returns the task, or null if it changed.
   */
  async takeRun(taskId, { id = null, agent, kind, computer, expect, githubMode, limits = reviewLimits(readConfig()), model = null, vendor = null, allowance = null }, liveOpts = {}) {
    const ref = this.col('tasks').doc(taskId);
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const task = fromDoc(snap);
      if (id && task.run?.id === id) return task;
      if (this.liveRun(task.run, now, liveOpts)) return null;
      if (expect && (task.status !== expect.status || phaseOf(task) !== expect.phase || Boolean(task.review) !== expect.review)) return null;
      if (approvalReason(task) || needsDeployApproval(task) || task.waitingOn?.length || taskStopReason(task, limits)) return null;
      if (kind === 'review') {
        // GH-355: a verdict waiting to post to GitHub is never re-run as a new AI review job.
        if (task.pendingReviewPost) return null;
        if ((await tx.get(this.col('agents').doc(agent))).data()?.reviewBreaker?.open) return null;
        if (task.reviewRetry?.agent && task.reviewRetry.agent !== agent) {
          const retryDoc = (await tx.get(this.col('agents').doc(task.reviewRetry.agent))).data();
          const retryOut = retryDoc?.status === 'out' && (!retryDoc.until || toDate(retryDoc.until) > now);
          if (!retryOut && !retryDoc?.reviewBreaker?.open) return null;
        }
      }
      // A job on another of the AI's allowances (Antigravity on its plan's Claude models) carries its
      // model and that model's company. Work it does counts as that company's too (task.workVendors),
      // so the review goes to a different company from both; a review by it counts as that company's.
      const onModel = model && vendor ? { model: String(model), vendor: String(vendor).toLowerCase(), ...(allowance && { allowance: String(allowance) }) } : {};
      const run = { ...(id ? { id } : {}), agent, kind, computer, pid: null, log: null, startedAt: now, ...(githubMode && { githubMode }), ...onModel };
      const bindAsk = Boolean(id && kind === 'work' && hasAskRunGrant(task));
      const askRun = bindAsk ? { ...task.askRun, runId: id } : task.askRun;
      const workPatch = {};
      if (onModel.vendor && kind !== 'review' && onModel.vendor !== vendorOf(agent)) {
        const ph = phaseOf(task);
        const key = CODE_PHASES.includes(ph) ? 'dev' : ph;
        const list = workVendorsOf(task, key);
        if (!list.includes(onModel.vendor)) workPatch[`workVendors.${key}`] = [...list, onModel.vendor];
      }
      tx.update(ref, { run, ...(bindAsk ? { askRun } : {}), ...workPatch, updatedAt: now });
      const workVendors = Object.keys(workPatch).length ? { ...(task.workVendors || {}), ...Object.fromEntries(Object.entries(workPatch).map(([k, v]) => [k.slice('workVendors.'.length), v])) } : task.workVendors;
      return { ...task, run, ...(bindAsk ? { askRun } : {}), ...(workVendors ? { workVendors } : {}) };
    });
  }

  /** The job started: its process and log. */
  /** Records a started job's process and log (and PR copy). False when the run lease is no longer this job's. */
  async runStarted(taskId, { pid, log, procStart, packet = null }, expected) {
    const ref = this.col('tasks').doc(taskId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const task = fromDoc(snap);
      const consumeAsk = Boolean(expected?.id && task.askRun?.runId === expected.id);
      if (!task.run || (expected && !sameRun(task.run, expected))) {
        if (consumeAsk) tx.update(ref, { askRun: FieldValue.delete() });
        return false;
      }
      tx.update(ref, {
        'run.pid': pid ?? null,
        'run.log': log || null,
        ...(procStart && { 'run.procStart': procStart }),
        ...(packet && { 'run.packet': packet }),
        ...(consumeAsk && { askRun: FieldValue.delete() }),
      });
      return true;
    });
  }

  /**
   * A job ended without moving its task on (or couldn't start): one more failed run, and a claim it
   * left behind is released. For work jobs, the failed AI is skipped on retry; for review jobs that
   * actually ran (GH-355), the review stays open and is retried by the same AI up to review.retries.
   */
  async runFailed(taskId, run, why = '', stillFailed = () => true, limits = reviewLimits(readConfig()), { breaker = true, preSpawn = false } = {}) {
    const ref = this.col('tasks').doc(taskId);
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const task = fromDoc(snap);
      const expectedId = run?.id || null;
      const resetAsk = Boolean(expectedId && task.askRun?.runId === expectedId && (preSpawn || task.run?.pid == null));
      if (!sameRun(task.run, run) || !stillFailed(task.run)) {
        if (preSpawn && expectedId && task.askRun?.runId === expectedId) {
          tx.update(ref, { askRun: { ...task.askRun, runId: null } });
        }
        return false;
      }
      const failedRun = task.run;
      // GH-355: if the reviewer already saved its verdict and died mid-post, keep the staged verdict
      // open for its PR comment retry rather than counting an AI failure.
      if (failedRun.kind === 'review' && task.pendingReviewPost?.by === failedRun.agent) {
        // Codex review of PR 386: a verdict saved for later posting (HUB_GITHUB=defer, postingAt null)
        // was never sent, so the job ending normally uses none of its post retries.
        const wasPosting = Boolean(task.pendingReviewPost.postingAt);
        const attempts = wasPosting ? Math.max(1, task.pendingReviewPost.attempts || 0) : (task.pendingReviewPost.attempts || 0);
        const error = wasPosting ? (task.pendingReviewPost.error || why || 'job ended before GitHub post completed') : (task.pendingReviewPost.error || null);
        const update = {
          run: null,
          pendingReviewPost: { ...task.pendingReviewPost, postingAt: null, attempts, error },
          updatedAt: now,
        };
        if (task.status === 'claimed' && task.claimedBy === failedRun.agent) {
          Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null });
        }
        tx.update(ref, update);
        return true;
      }
      // A review that couldn't start because its pull request couldn't be read (AH-0190) is not the
      // reviewer's failure, so it doesn't count toward that AI's review breaker.
      if (failedRun.kind === 'review' && breaker) {
        const agentRef = this.col('agents').doc(failedRun.agent);
        const prior = (await tx.get(agentRef)).data()?.reviewBreaker;
        if (!prior?.open) {
          const tasks = [...new Set([...(prior?.tasks || []), taskId])];
          const reviewBreaker = { tasks, open: tasks.length >= limits.breaker, lastTask: taskId, why: String(why || '') };
          tx.set(agentRef, { name: failedRun.agent, reviewBreaker }, { merge: true });
        }
      }
      const count = (task.runFailures?.count || 0) + 1;
      const pinSameReviewer = failedRun.kind === 'review' && breaker && !preSpawn;
      const update = {
        run: null,
        runFailures: { count, lastAgent: failedRun.agent, kind: failedRun.kind || 'work', at: now, why: String(why || '') },
        ...(pinSameReviewer ? { reviewRetry: { agent: failedRun.agent, count, why: String(why || ''), at: now } } : {}),
        ...(resetAsk ? { askRun: { ...task.askRun, runId: null } } : {}),
        updatedAt: now,
      };
      if (task.status === 'claimed' && task.claimedBy === failedRun.agent) Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null });
      const stopped = taskStopReason(update, limits);
      if (stopped && task.github?.issue) update.githubDirty = true;
      tx.update(ref, update);
      const note = stopped
        ? `Automatic dispatch stopped: ${stopped}.`
        : `${failedRun.agent}'s ${failedRun.kind || 'work'} job ended without moving the task on${why ? ` (${why})` : ''}`;
      this.logEvent(ref, { agent: 'hub', role: null, action: 'note', note }, tx);
      return true;
    });
  }

  /**
   * A job ended because its AI hit its plan's usage limit: a pause, not a failure. The AI is marked
   * out until `until` (never shortened if it is already out for longer), the run and any claim it
   * left are released so another AI can take the task, and no failed run is counted, so the task is
   * never parked for it and the AI's review breaker doesn't move.
   */
  async runPaused(taskId, run, { why = '', until = null, allowance = null } = {}, stillFailed = () => true) {
    const ref = this.col('tasks').doc(taskId);
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const task = fromDoc(snap);
      if (!sameRun(task.run, run) || !stillFailed(task.run)) return false;
      const pausedRun = task.run;
      const agentRef = this.col('agents').doc(pausedRun.agent);
      const agent = (await tx.get(agentRef)).data();
      const current = agent?.status === 'out' ? (agent.until ? toDate(agent.until) : 'open') : null;
      const keep = current === 'open' || (current && until && current > until);
      if (allowance) {
        // An AI with a second allowance to use (models.perAi.<ai>.whenOut): only this allowance is
        // used up, so only it is held; dispatch moves the AI's jobs to the other one meanwhile.
        const held = agent?.allowanceOut?.[allowance.id] ? toDate(agent.allowanceOut[allowance.id]) : null;
        const at = held && until && held > until ? held : (until || new Date(now.getTime() + DEFAULT_HOLD_MINUTES * 60_000));
        tx.set(agentRef, { name: pausedRun.agent, allowanceOut: { [allowance.id]: at }, updatedAt: now }, { merge: true });
      } else if (!keep) {
        tx.set(agentRef, {
          name: pausedRun.agent, status: 'out', until: until || null,
          note: `usage limit reached (noticed by the hub on ${taskId})`, updatedAt: now,
          outSince: agent?.outSince && (current === 'open' || current > now) ? agent.outSince : now, // GH-52
        }, { merge: true });
      }
      const expectedId = run?.id || null;
      const resetAsk = Boolean(expectedId && task.askRun?.runId === expectedId && task.run?.pid == null);
      const update = {
        run: null,
        // The count stays where it was: a limit is not the task's failure. Remembering the AI sends
        // the retry to another one even after its hold ends.
        runFailures: { count: task.runFailures?.count || 0, lastAgent: pausedRun.agent, at: now, why: 'usage limit reached' },
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(resetAsk ? { askRun: { ...task.askRun, runId: null } } : {}),
        updatedAt: now,
      };
      if (task.status === 'claimed' && task.claimedBy === pausedRun.agent) Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null });
      tx.update(ref, update);
      const back = until ? ` until ${until.toISOString()}` : '';
      const what = allowance ? `its ${allowance.label} allowance is used up${back}` : `it is out${back}`;
      this.logEvent(ref, {
        agent: 'hub', role: null, action: 'note',
        note: `${pausedRun.agent} hit its usage limit during its ${pausedRun.kind || 'work'} job, so ${what}; the task goes to another AI (not counted as a failed run)${why ? `. Its last words: ${String(why).slice(0, 200)}` : ''}`,
      }, tx);
      return true;
    });
  }

  async reviewBreakers() {
    const agents = await this.agents();
    return new Map(agents.filter((agent) => agent.reviewBreaker?.open)
      .map((agent) => [agent.name, agent.reviewBreaker]));
  }

  async resetReviewBreaker(agent) {
    agent = normalizeName(agent, 'agent name');
    await this.col('agents').doc(agent).set({ name: agent, reviewBreaker: null }, { merge: true });
  }

  /** Records that a task's work went live: an event on the task and the project's latest deploys. */
  async deployed({ taskId, agent, what }) {
    agent = normalizeName(agent, 'agent name');
    ({ what } = this.guardText([{ key: 'what', where: 'What went live', text: what }]).values);
    const now = this.now();
    const taskRef = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const taskSnap = await tx.get(taskRef);
      if (!taskSnap.exists) throw new HubError(`There's no task "${taskId}".`);
      const task = fromDoc(taskSnap);
      requireApprovals(task, { recordingDeploy: true });
      const entry = { task: task.id, what: String(what || '').trim() || task.title, by: agent, at: now };
      const ref = this.col('projects').doc(task.project);
      const snap = await tx.get(ref);
      const list = [entry, ...((snap.exists && snap.data().deploys) || [])].slice(0, 20);
      tx.set(ref, { name: task.project, deploys: list, updatedAt: now }, { merge: true });
      this.logEvent(taskRef, { agent, role: 'deployer', action: 'deployed', note: entry.what }, tx);
      return entry;
    });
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

  /**
   * localPaths: the tasks.localPaths settings (default: read from config.json). mayRefuse false
   * (GitHub import) only ever warns. Warnings come back as localPathWarnings (AH-0203).
   */
  async addTask({ title, details = '', project, priority = 2, agent = null, role = null, phase = undefined, assignee = null, askedBy = null, kind = null, askRun = false, size = null, labels = [], route = null, cloudBuild = null, builder = null, builderVendor = null, followUpOf = null, localPaths = undefined, mayRefuse = true, config = undefined, workflow = null, skip = [], skipWhy = '', goesLive = null, report = null }) {
    const cfg = await this.configWithShared(config);
    title = String(title || '').trim();
    if (!title) throw new HubError('A task needs a title, e.g. hub task new "Write the login page".');
    // A GitHub import (mayRefuse false) is redacted and stripped instead of refused.
    const guarded = this.guardText([
      { key: 'title', where: 'The title', text: title },
      { key: 'details', where: 'The details', text: String(details || '') },
    ], { mayRefuse });
    ({ title, details } = guarded.values);
    const localPathWarnings = checkLocalPaths([
      { where: 'The title', text: title, mode: 'prose' },
      { where: 'The details', text: details, mode: 'prose' },
    ], localPaths ?? localPathSettings(cfg), { mayRefuse });
    priority = checkPriority(priority);
    project = normalizeName(project, 'project');
    const cleanLabels = Array.isArray(labels)
      ? [...new Set(labels.map((l) => String(typeof l === 'string' ? l : l?.name || '').trim()).filter(Boolean))]
      : [];
    const resolvedSize = size ? normalizeName(size, 'task size') : taskSize({ labels: cleanLabels });
    if (kind !== null && !TASK_KINDS.includes(kind)) throw new HubError(`Unknown task kind "${kind}". Choose: ${TASK_KINDS.join(', ')}.`);
    const by0 = agent ? normalizeName(agent, 'agent name') : 'user';
    // GH-349: the task's workflow, copied onto it so later edits to the workflow don't change it.
    // GH-353: a monthly review's details are a report that quotes the settings (forced topics
    // included), so only its fixed title is checked against workflows.forced. It never has code.
    const flow = this.chooseWorkflow({ workflow, labels: cleanLabels, title, details: report ? '' : details, kind, size: resolvedSize, skip, skipWhy, goesLive, by: by0 }, cfg);
    const resolvedPhase = startingPhaseForTask({ phase, size: resolvedSize, labels: cleanLabels, ...flow.fields }, cfg, 'planning');
    phase = checkPhase(resolvedPhase);
    const normalizedAssignee = assignee ? normalizeName(assignee, 'agent name') : null;
    const normalizedBuilder = builder ? normalizeName(builder, 'builder name') : null;
    const cbInfo = cloudBuildInfo({ route, cloudBuild, labels: cleanLabels, builder: normalizedBuilder, assignee: normalizedAssignee }, cfg);
    if (cbInfo.matched && !cbInfo.allowed) throw new HubError(cbInfo.reason);
    const finalBuilder = normalizedBuilder || (cbInfo.matched ? cbInfo.builder : null);
    const finalBuilderVendor = builderVendor
      ? normalizeName(builderVendor, 'vendor name')
      : (finalBuilder ? vendorOf(finalBuilder) : null);
    const normalizedFollowUpOf = followUpOf ? String(followUpOf).trim().toUpperCase() : null;
    const now = this.now();
    const by = agent ? normalizeName(agent, 'agent name') : 'user';
    const data = {
      title,
      details: String(details || ''),
      project,
      priority,
      phase,
      status: ['done', 'cancelled'].includes(phase) ? 'done' : 'todo',
      createdBy: by,
      createdAt: now,
      updatedAt: now,
      claimedBy: null,
      claimedAt: null,
      claimedRole: null,
      workedBy: {},
      links: {},
      assignee: normalizedAssignee,
      ...(kind ? { kind } : {}),
      ...(askedBy ? { askedBy: String(askedBy) } : {}),
      ...(resolvedSize ? { size: resolvedSize } : {}),
      ...(cleanLabels.length ? { labels: cleanLabels } : {}),
      ...(route ? { route: String(route).trim() } : {}),
      ...(cloudBuild !== null && cloudBuild !== undefined && cloudBuild !== false ? { cloudBuild } : {}),
      ...(finalBuilder ? { builder: finalBuilder } : {}),
      ...(finalBuilderVendor ? { builderVendor: finalBuilderVendor } : {}),
      ...(normalizedFollowUpOf ? { followUpOf: normalizedFollowUpOf } : {}),
      ...(report ? { report: String(report) } : {}),
      ...(askRun && !['done', 'cancelled', 'review'].includes(phase) ? { askRun: { phase, runId: null } } : {}),
      ...flow.fields,
    };
    const initialMetrics = emptyTaskMetrics(data, { now, config: cfg });
    if (initialMetrics) data.metrics = initialMetrics;
    const projectRef = this.col('projects').doc(project);
    const parentRef = normalizedFollowUpOf ? this.col('tasks').doc(normalizedFollowUpOf) : null;
    const id = await this.db.runTransaction(async (tx) => {
      // A unique task ID like AH-0042: a short project code, then the next number for that project.
      const proj = await tx.get(projectRef);
      const parentSnap = parentRef ? await tx.get(parentRef) : null;
      let key = proj.exists ? proj.data().key : null;
      const isNewKey = !key;
      if (!key) {
        const base = projectKey(project);
        for (let i = 1; i < 50 && !key; i++) {
          const candidate = i === 1 ? base : `${base}${i}`;
          const taken = await tx.get(this.col('projectKeys').doc(candidate));
          if (!taken.exists || taken.data().project === project) key = candidate;
        }
        if (!key) throw new HubError('Could not choose a code for this project; please try again.');
      }
      const n = (proj.exists && proj.data().nextTask) || 1;
      const taskId = `${key}-${String(n).padStart(4, '0')}`;
      const taskRef = this.col('tasks').doc(taskId);
      tx.set(projectRef, { name: project, key, nextTask: n + 1, updatedAt: now }, { merge: true });
      if (isNewKey) tx.set(this.col('projectKeys').doc(key), { project });
      tx.create(taskRef, data);
      this.logEvent(taskRef, { agent: by, role: role || 'creator', action: 'created', to: phase, note: title }, tx);
      if (flow.fields.workflow) {
        this.logEvent(taskRef, { agent: by, role: role || 'creator', action: 'workflow', to: flow.fields.workflow, note: `${flow.fields.workflowBy}: ${formatSteps(flow.fields.steps)}` }, tx);
        for (const s of flow.fields.skips || []) this.logEvent(taskRef, { agent: s.by, role: role || 'creator', action: 'skip', from: s.phase, note: s.why || '' }, tx);
      }
      if (parentSnap?.exists && safePilotSettings(cfg).metrics) {
        const parentTask = fromDoc(parentSnap);
        const updatedMetrics = recordTaskMetrics(parentTask, { followUpTask: taskId }, { config: cfg, now });
        if (updatedMetrics) tx.update(parentRef, { metrics: updatedMetrics, updatedAt: now });
      }
      return taskId;
    });
    return { id, ...data, ...(localPathWarnings.length ? { localPathWarnings } : {}), ...(guarded.notes.length ? { guardNotes: guarded.notes } : {}), ...(flow.warnings.length ? { workflowWarnings: flow.warnings } : {}) };
  }

  /**
   * GH-349: the workflow fields for a new task ({ fields, warnings }). A task that names no workflow
   * but has a size listed in the older phases.bySize setting keeps that behavior (no steps).
   */
  chooseWorkflow({ workflow, labels, title, details, kind, size, skip, skipWhy, goesLive, by }, cfg) {
    const settings = safeWorkflowSettings(cfg);
    const label = workflowLabel(labels);
    const asked = workflow || (label && Object.hasOwn(settings.list, label) ? label : null);
    const skips = (Array.isArray(skip) ? skip : String(skip || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
    // A forced topic (sign-in, billing, ...) always gets the full workflow, even for a size listed in
    // the older phases.bySize setting, so that setting can't quietly turn the protection off.
    const forced = Object.hasOwn(settings.list, FORCED_WORKFLOW) && forcedTopic({ title, details, labels }, settings.forced);
    if (!asked && !forced && size && phasesBySizeHas(cfg, size)) {
      if (skips.length) throw new HubError('--skip works with workflows; this task uses the older phases.bySize sizes. Give it a workflow with --workflow.');
      return { fields: {}, warnings: [] };
    }
    const chosen = resolveWorkflow({ workflow, labels, title, details, kind }, settings);
    if (chosen.name === NO_WORKFLOW) {
      if (skips.length) throw new HubError('--skip works with workflows, and this task has none (workflows.default is none). Give it one with --workflow.');
      return { fields: {}, warnings: chosen.warnings };
    }
    const steps = [...settings.list[chosen.name].steps];
    const live = goesLive === null || goesLive === undefined ? settings.goesLiveByDefault : Boolean(goesLive);
    const fields = { workflow: chosen.name, workflowBy: chosen.chosenBy, steps, goesLive: live, skips: [] };
    const at = this.now();
    for (const raw of skips) {
      const phase = normalizeStep(raw, '--skip').replace(/\?$/, '');
      const why = String(skipWhy || '').trim();
      if (by !== 'user' && !why) throw new HubError(`Say why ${stepLabel(phase)} can be skipped (--skip-why "..."); the next reviewer checks it.`);
      const refusal = skipRefusal(fields, phase);
      if (refusal) throw new HubError(`Can't skip ${stepLabel(phase)}: ${refusal}`);
      if (!fields.skips.some((s) => s.phase === phase)) fields.skips.push({ phase, by, why, at });
    }
    return { fields, warnings: chosen.warnings };
  }

  /** GH-349: shared settings (settings/shared in the database), as { "<key>": value }. */
  async sharedValues() {
    const snap = await this.col('settings').doc(SHARED_SETTINGS_DOC).get();
    return snap.exists ? (snap.data().values || {}) : {};
  }

  /** Who last changed each shared setting: { "<key>": { by, askedBy, at, viaMcp } }. */
  async sharedChanges() {
    const snap = await this.col('settings').doc(SHARED_SETTINGS_DOC).get();
    const changed = snap.exists ? (snap.data().changed || {}) : {};
    return Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, { ...v, at: toDate(v.at) }]));
  }

  /**
   * The config with shared settings laid over it. Shared values always win over the same key in a
   * computer's config.json (issue sync passes that file in), so every computer behaves the same.
   */
  async configWithShared(config) {
    const base = this.effectiveConfig(config);
    if (!this.db) return base;
    return mergeShared(base, await this.sharedValues());
  }

  /**
   * Sets (or with value undefined, clears) one shared setting. The caller has already checked the
   * value and who may change it (src/settings.js). Records who, who asked and the old value.
   */
  async setSharedSetting({ key, value, by = 'user', askedBy = null, viaMcp = false, note = '' }) {
    const ref = this.col('settings').doc(SHARED_SETTINGS_DOC);
    const now = this.now();
    by = normalizeName(by, 'name');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : {};
      const values = { ...(data.values || {}) };
      const previous = Object.hasOwn(values, key) ? values[key] : null;
      if (value === undefined) delete values[key];
      else values[key] = value;
      const change = { by, at: now, viaMcp: Boolean(viaMcp), ...(askedBy ? { askedBy: String(askedBy) } : {}) };
      tx.set(ref, { values, changed: { ...(data.changed || {}), [key]: change }, updatedAt: now });
      tx.create(this.col('settingChanges').doc(), {
        key, previous, value: value === undefined ? null : value, action: value === undefined ? 'unset' : 'set', ...change, ...(note ? { note: String(note) } : {}),
      });
      return { key, previous, value: value === undefined ? null : value, ...change };
    }).then(async (result) => {
      // Codex review of PR 358: with the CI check turned off, passed reviews waiting for it move on.
      if (key !== 'workflows.requireCi' || value !== false) return result;
      const released = [];
      for (const d of (await this.col('tasks').where('status', 'in', OPEN).get()).docs) {
        if (!d.data().ciHold) continue;
        const moved = await this.releaseCiHold({ taskId: d.id });
        if (moved?.movedTo) released.push(d.id);
      }
      return released.length ? { ...result, released } : result;
    });
  }

  /** The latest changes to shared settings, newest first. */
  async settingHistory({ key = null, limit = 20 } = {}) {
    let q = this.col('settingChanges');
    if (key) q = q.where('key', '==', key);
    const snap = await q.orderBy('at', 'desc').limit(limit).get();
    return snap.docs.map((d) => ({ id: d.id, ...d.data(), at: toDate(d.data().at) }));
  }

  /**
   * GH-349: moves a task to another workflow. Moving up (the new workflow keeps every step of the
   * old one) is open to any AI; anything else needs the person (person: true, checked by the
   * command). Skips are cleared, and the task goes back to the first step it missed.
   */
  async setWorkflow({ taskId, workflow, agent = 'user', note = '', person = false, config = undefined }) {
    const cfg = await this.configWithShared(config);
    const settings = safeWorkflowSettings(cfg);
    const name = String(workflow || '').trim().toLowerCase();
    if (!Object.hasOwn(settings.list, name)) throw new HubError(`There's no workflow "${workflow}". Workflows: ${Object.keys(settings.list).join(', ')} (hub workflow list).`);
    agent = normalizeName(agent, 'agent name');
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: note }]).values);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const from = phaseOf(task);
      if (CLOSED_PHASES.includes(from)) throw new HubError(`Task ${task.id} is already ${from}.`);
      const steps = [...settings.list[name].steps];
      const up = isMoveUp(task, steps);
      // GH-350: choosing the workflow is the triage step's job (its reviewer checks the choice), so
      // during triage an AI may pick a lighter one, unless the person picked it or a topic forces full.
      const topic = forcedTopic(task, settings.forced);
      if (topic && name !== FORCED_WORKFLOW && !up && Object.hasOwn(settings.list, FORCED_WORKFLOW) && !person) {
        throw new HubError(`${task.id} is about ${topic}, so it keeps the ${FORCED_WORKFLOW} workflow (workflows.forced). Only the person can change that.`);
      }
      // Only a workflow nobody picked on purpose (the default, or one triage chose) is triage's to change.
      const triaging = from === 'triage' && (task.workflowBy === 'default' || /^(kind|triage by)\b/.test(task.workflowBy || ''));
      if (!up && !person && !triaging) {
        throw new HubError(`${task.id} would lose steps moving from ${task.workflow || 'its phases'} to ${name}. Only the person can move a task to a lighter workflow${from === 'triage' ? ' that someone picked on purpose' : ' once triage is over'}: hub task workflow ${task.id} ${name}, in a terminal, without --agent.`);
      }
      const update = { workflow: name, workflowBy: triaging && !up ? `triage by ${agent}` : `${up ? 'moved up' : 'moved'} by ${agent}`, steps, skips: [], updatedAt: now };
      if (typeof task.goesLive !== 'boolean') update.goesLive = settings.goesLiveByDefault;
      const next = { ...task, ...update };
      const reviewed = (p) => {
        const r = task.reviews?.[p === 'review' ? 'dev' : p];
        return Boolean(r && (r.verdict === 'pass' || r.verdict === 'changes'));
      };
      const order = (p) => PHASES.indexOf(p);
      const missed = effectiveSteps(next).find((p) => order(p) < order(from) && !reviewed(p));
      if (missed) Object.assign(update, { phase: missed, status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null, review: null, ...END_RUN });
      tx.update(ref, update);
      this.logEvent(ref, { agent, role: 'workflow', action: 'workflow', from: task.workflow || null, to: name, change: workflowChange(task, steps), note: note || formatSteps(steps) }, tx);
      if (missed) this.logEvent(ref, { agent, role: 'workflow', action: 'phase', from, to: missed, note: `back to ${stepLabel(missed)}, a step the ${task.workflow || 'old'} workflow didn't have` }, tx);
      return { ...task, ...update, from, movedUp: up, backTo: missed || null };
    });
  }

  /**
   * GH-349: leaves one step of a task out. An AI must say why (the next reviewer checks it); the
   * person needn't. Review of code can never be skipped. Only steps still ahead can be skipped.
   */
  async skipStep({ taskId, step, agent = 'user', why = '', person = false }) {
    const phase = normalizeStep(step, 'The step').replace(/\?$/, '');
    agent = normalizeName(agent, 'agent name');
    ({ note: why } = this.guardText([{ key: 'note', where: 'The reason', text: why }]).values);
    why = String(why || '').trim();
    if (!person && !why) throw new HubError(`Say why ${stepLabel(phase)} can be skipped: --note "..." (the next reviewer checks it).`);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      if (!effectiveSteps(task)) throw new HubError(`${task.id} has no workflow, so it has no steps to skip. Give it one: hub task workflow ${task.id} <name>.`);
      const from = phaseOf(task);
      if (PHASES.indexOf(phase) <= PHASES.indexOf(from)) throw new HubError(`${task.id} is already at ${stepLabel(from)}; only steps still ahead can be skipped.`);
      const refusal = skipRefusal(task, phase);
      if (refusal) throw new HubError(`Can't skip ${stepLabel(phase)}: ${refusal}`);
      if ((task.skips || []).some((s) => s.phase === phase)) return { ...task, unchanged: true };
      const skips = [...(task.skips || []), { phase, by: agent, why, at: now }];
      tx.update(ref, { skips, updatedAt: now });
      this.logEvent(ref, { agent, role: 'workflow', action: 'skip', from: phase, note: why }, tx);
      return { ...task, skips };
    });
  }

  /** GH-349: whether the task's change goes live (runs its runbook? and deploy? steps). */
  async setGoesLive({ taskId, on, agent = 'user', note = '' }) {
    agent = normalizeName(agent, 'agent name');
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: note }]).values);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      if (CLOSED_PHASES.includes(phaseOf(task))) throw new HubError(`Task ${task.id} is already ${phaseOf(task)}.`);
      const goesLive = Boolean(on);
      tx.update(ref, { goesLive, updatedAt: now });
      this.logEvent(ref, { agent, role: 'workflow', action: 'goes-live', to: goesLive ? 'on' : 'off', note }, tx);
      return { ...task, goesLive };
    });
  }

  /**
   * GH-349: on a task with a workflow, where a forward move really goes (see stepDestination).
   * Refuses a move that jumps over a step still to do, unless forced by the person.
   */
  /**
   * GH-350: workflows.requireCi. Leaving test, or moving past review, needs the automatic tests
   * (CI) on the task's pull request to have passed, as last recorded (hub task ci). Only the person
   * can force it. A reviewer's move isn't refused: it returns the reason, and setPhase holds the
   * task (task.ciHold) until the tests pass.
   */
  ciCheck(task, from, to, { force = false, byReviewer = false, settings }) {
    if (force) return null;
    const why = ciRefusal(task, from, to, settings);
    if (!why) return null;
    if (byReviewer) return why;
    throw new HubError(why);
  }

  stepMove(task, from, to, force, warnings, { lenient = false } = {}) {
    if (force) return to;
    const dest = stepDestination(task, from, to);
    // A step already reviewed (done before, then the task went back) isn't jumped. Review itself is
    // the review gate on the code, which gateMove enforces (a GitHub review may stand in for it).
    // Runbook? and deploy? are for a change that goes live: finishing without them means it doesn't.
    const ifLive = new Set((task.steps || []).filter((x) => x.endsWith('?')).map((x) => x.slice(0, -1)));
    const jumped = dest.skipped.filter((p) => p !== 'review' && !ifLive.has(p) && !['pass', 'changes'].includes(task.reviews?.[p]?.verdict));
    if (jumped.length && lenient) {
      // A reviewer's verdict is already saved: send the task to the step it would have jumped.
      warnings.push(`${task.id} follows the ${task.workflow} workflow, so it goes to ${stepLabel(jumped[0])}, not ${stepLabel(to)}.`);
      return jumped[0];
    }
    if (jumped.length) {
      const nextUp = jumped[0];
      throw new HubError(`${task.id} follows the ${task.workflow} workflow (${formatSteps(task.steps)}), so ${stepLabel(nextUp)} comes next. ` +
        `Move it there: hub task phase ${task.id} ${nextUp}. To leave a step out, say why: hub task skip ${task.id} ${stepLabel(nextUp)} --note "...".`);
    }
    if (dest.redirected) warnings.push(`The ${task.workflow} workflow has no ${stepLabel(to)} step, so ${task.id} goes to ${stepLabel(dest.to)}.`);
    return dest.to;
  }

  /** The history of a task, oldest first. */
  async taskEvents(id) {
    const snap = await this.col('tasks').doc(String(id).trim()).collection('events').orderBy(FieldPath.documentId()).get();
    return snap.docs.map(fromDoc);
  }

  /**
   * Adds a line to a task's history (inside a transaction when tx is given). The entry's ID
   * sorts by time, then by the order it was written, so history is in order even within a millisecond.
   */
  logEvent(taskRef, event, tx = null) {
    const at = this.now();
    EVENT_SEQ = (EVENT_SEQ + 1) % 1e6;
    const id = `${String(at.getTime()).padStart(15, '0')}-${String(EVENT_SEQ).padStart(6, '0')}-${crypto.randomBytes(3).toString('hex')}`;
    const ref = taskRef.collection('events').doc(id);
    // AH-0115 backstop: history is posted to GitHub, so a note that reached here unchecked is
    // redacted and stripped (never refused: the write it belongs to is already under way).
    const note = typeof event.note === 'string' ? scrubText(event.note, this.guardConfig ?? safeGuardSettings(readConfig())) : event.note;
    const data = { at, ...event, ...(note !== event.note ? { note } : {}) };
    if (tx) tx.create(ref, data);
    else return ref.create(data);
  }

  /**
   * The review gate, shared by every move forward (setPhase and done), inside their transaction.
   * Returns the task when the move waits for a review instead (or the task is already waiting for
   * one), or null when the move can go ahead (adding a warning to `warnings` if it skips a review).
   * A task already waiting for a review keeps it as it is (where it will move to, who did the work,
   * a reviewer's claim) when it's asked to move on again; only a new summary replaces the saved one.
   */
  gateMove(tx, ref, task, { to, agent, role, note, now, force, gatesOn, warnings, verb, summary, queuedPrs = null, config = null }) {
    const from = phaseOf(task);
    const gate = gateFor(task, to, config);
    // dev -> test -> review needs no gate of its own, but a dev review already pending must survive it.
    const pendingIntoReview = Boolean(task.review) && ['dev', 'test'].includes(from) && ['test', 'review'].includes(to);
    if (!gate && !pendingIntoReview) return null;
    // A pending review stays as it is when the task is asked to move on again, also after review
    // gates are turned off (AH-0014).
    if (task.review && !force) {
      const update = summary && summary !== task.summary ? { summary, updatedAt: now } : null;
      if (update) tx.update(ref, update);
      if (task.review.next !== to) warnings.push(`It's already waiting for a review of the ${task.review.phase} work, to move to ${task.review.next}; that stays as it is.`);
      return { ...task, ...(update || {}), from, warnings, waitingReview: true };
    }
    if (!gate) return null;
    if (gatesOn && !force) {
      const author = task.workedBy?.[gate] || (gate === 'dev' ? builderOf(task) : null) || (task.status === 'claimed' ? task.claimedBy : null) || agent;
      const authorVendor = (gate === 'dev' ? builderVendorOf(task) : null) || vendorOf(author);
      const review = { phase: gate, next: to, author, ...(authorVendor ? { authorVendor } : {}), requestedBy: agent, at: now, note };
      const queue = initialReviewQueue(task, queuedPrs, now);
      const update = {
        review, updatedAt: now, status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null,
        [`workedBy.${from}`]: task.workedBy?.[from] || agent, ...END_RUN,
        ...(gate === 'dev' && !task.builder && author ? { builder: author } : {}),
        ...(gate === 'dev' && !task.builderVendor && authorVendor ? { builderVendor: authorVendor } : {}),
        ...(queue ? { reviewQueue: queue } : {}),
        ...(task.reviewDropped ? { reviewDropped: FieldValue.delete() } : {}),
        ...(task.reviewNotice ? { reviewNotice: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}),
        ...(task.askRun ? { askRun: FieldValue.delete() } : {}),
      };
      if (summary !== undefined) update.summary = summary || task.summary || '';
      tx.update(ref, update);
      this.logEvent(ref, { agent, role, action: 'review-requested', from: gate, to, note }, tx);
      const { [`workedBy.${from}`]: _w, askRun: _a, reviewDropped: _d, reviewNotice: _n, reviewRetry: _rr, pendingReviewPost: _p, ...plain } = update;
      const baseTask = { ...task };
      for (const k of ['askRun', 'reviewDropped', 'reviewNotice', 'reviewRetry', 'pendingReviewPost']) delete baseTask[k];
      return { ...baseTask, ...plain, workedBy: { ...(task.workedBy || {}), [from]: task.workedBy?.[from] || agent }, from, warnings, waitingReview: true };
    }
    warnings.push(
      gatesOn
        ? `${verb === 'finish' ? 'Finished' : 'Moved on'} without a review of the ${gate} work (--force).`
        : `The ${gate} work wasn't reviewed by another AI. ${verb === 'finish' ? 'Another AI can still check it' : 'Before moving on, another AI can check it'}:  hub task review ${task.id} pass|changes|fail --agent <name>`
    );
    return null;
  }

  /**
   * Moves a task to any phase (forward, back, or skipping some). The task is handed back
   * (unclaimed) so the right AI can pick up the next phase, unless keep is true.
   * Review gates: moving on from any phase's work that no other AI has reviewed
   * gives a warning; with the project's gates on, the task instead waits for a review and
   * moves on by itself once it passes (force skips the gate).
   * Returns the task plus from, warnings, and waitingReview when it's waiting.
   */
  async setPhase({ taskId, phase, agent, role = null, note = '', keep = false, force = false, byReviewer = false, keepReview = false, reviewedSha = null, reviewSource = null, queuedPrs = null, config = undefined, [GITHUB_ISSUE_STATE]: issueState }) {
    const cfg = await this.configWithShared(config);
    const flowSettings = safeWorkflowSettings(cfg);
    agent = normalizeName(agent, 'agent name');
    phase = checkPhase(phase);
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: note }]).values);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const from = phaseOf(task);
      const githubClose = issueState === 'closed' && phase === 'done' && !CLOSED_PHASES.includes(from);
      const githubReopen = issueState === 'open' && CLOSED_PHASES.includes(from) && !CLOSED_PHASES.includes(phase);
      if (phase !== 'cancelled' && !githubClose && !githubReopen) requireApprovals(task);
      const proj = await tx.get(this.col('projects').doc(task.project));
      const gatesOn = gatesEnabled(proj.exists ? proj.data() : null);
      const warnings = [];
      // GH-349: a task with a workflow goes to its next step; jumping over one needs a skip.
      if (!githubClose && !githubReopen) {
        phase = this.stepMove(task, from, phase, force, warnings, { lenient: byReviewer });
        const ciWhy = this.ciCheck(task, from, phase, { force, byReviewer, settings: flowSettings });
        if (ciWhy) {
          // A reviewer's verdict stands, but the move waits for the tests: recordCi moves it on
          // once they pass, or back to code if they fail. The hold is for the commit that was
          // reviewed: a newer one needs its own review (recordCi sends the task back to code).
          const sha = reviewedSha || task.ci?.sha || null;
          const ciHold = { next: phase, by: agent, at: now, ...(sha ? { sha: String(sha) } : {}), ...(reviewSource ? { source: reviewSource } : {}) };
          const hold = { ciHold, status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null, updatedAt: now, ...END_RUN };
          tx.update(ref, hold);
          this.logEvent(ref, { agent, role: 'reviewer', action: 'ci-hold', from, to: phase, note: ciWhy }, tx);
          return { ...task, ...hold, from, ciHeld: true, warnings: [...warnings, `${ciWhy} It moves on to ${phase} by itself once they pass.`] };
        }
      }
      const held = this.gateMove(tx, ref, task, { to: phase, agent, role: role || PHASE_ROLES[from] || null, note: String(note || ''), now, force, gatesOn, warnings, verb: 'move', queuedPrs, config: cfg });
      if (held) return held;
      const workedBy = { ...(task.workedBy || {}) };
      if (from !== phase && !CLOSED_PHASES.includes(from) && (!byReviewer || from === 'review')) workedBy[from] = agent;
      const builderPatch = {};
      if (from === 'dev' && from !== phase && !byReviewer) {
        builderPatch.builder = agent;
        const v = vendorOf(agent);
        if (v) builderPatch.builderVendor = v;
      }
      if (from === 'review' && workedBy.review && workedBy.dev && workedBy.review === workedBy.dev) {
        warnings.push(`The review was done by the same AI that developed it (${workedBy.dev}). A review by a different AI catches more.`);
      }
      const closed = CLOSED_PHASES.includes(phase);
      const clearAsk = Boolean(task.askRun && (from !== phase || closed));
      const clearGithubReview = Boolean(task.githubReview && from !== phase && phase === 'dev');
      // GH-350: back to code means new commits, so the automatic tests are checked again.
      const clearCi = Boolean(task.ci && from !== phase && phase === 'dev');
      const enteringReview = phase === 'review';
      const queue = enteringReview ? initialReviewQueue(task, queuedPrs, now) : null;
      const update = {
        phase, workedBy, ...builderPatch, updatedAt: now, review: null, ...END_RUN,
        ...(clearAsk ? { askRun: FieldValue.delete() } : {}),
        ...(clearGithubReview ? { githubReview: FieldValue.delete() } : {}),
        ...(clearCi ? { ci: FieldValue.delete() } : {}),
        ...(task.ciHold ? { ciHold: FieldValue.delete() } : {}),
        ...(queue ? { reviewQueue: queue } : (task.reviewQueue && !enteringReview ? { reviewQueue: FieldValue.delete() } : {})),
        ...(task.reviewDropped ? { reviewDropped: FieldValue.delete() } : {}),
        ...(task.reviewNotice ? { reviewNotice: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}),
      };
      const metrics = recordTaskMetrics({ ...task, ...builderPatch }, { phase, ...builderPatch }, { config: cfg, now });
      if (metrics) update.metrics = metrics;
      // Coming back to a phase means its work changes, so it needs a fresh review (and a fresh deploy OK).
      if (from !== phase && GATED.includes(phase) && task.reviews?.[phase] && !keepReview) update[`reviews.${phase}`] = FieldValue.delete();
      const enteringDeploy = from !== phase && phase === 'deploy';
      if (enteringDeploy) Object.assign(update, { deployApprovedBy: null, deployApprovedAt: null });
      if (githubReopen && !needsApproval(task)) Object.assign(update, { githubNeedsApproval: 'reopened', approvedBy: null, approvedAt: null });
      if (closed) Object.assign(update, { status: 'done', doneBy: agent, doneAt: now, claimedBy: null, claimedAt: null, claimedRole: null });
      else if (keep && !enteringDeploy && task.status === 'claimed' && task.claimedBy === agent) Object.assign(update, { claimedRole: role || PHASE_ROLES[phase] });
      else Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null });
      tx.update(ref, update);
      this.logEvent(ref, { agent, role: role || (byReviewer ? 'reviewer' : PHASE_ROLES[from]) || null, action: 'phase', from, to: phase, note: String(note || '') }, tx);
      const { [`reviews.${phase}`]: _r, askRun: _a, githubReview: _g, ci: _c, ciHold: _h, reviewQueue: _rq, reviewDropped: _rd, reviewNotice: _rn, reviewRetry: _rr, pendingReviewPost: _pr, ...plain } = update;
      const reviews = { ...(task.reviews || {}) };
      if (`reviews.${phase}` in update) delete reviews[phase];
      const baseTask = { ...task };
      if (clearAsk) delete baseTask.askRun;
      if (clearGithubReview) delete baseTask.githubReview;
      for (const k of ['reviewDropped', 'reviewNotice', 'reviewRetry', 'pendingReviewPost']) delete baseTask[k];
      if (!enteringReview && !queue) delete baseTask.reviewQueue;
      else if (queue) plain.reviewQueue = queue;
      return { ...baseTask, ...plain, reviews, from, warnings };
    });
  }

  /** Mirrors a linked issue's close or reopen as reported by GitHub. */
  async syncIssuePhase({ taskId, phase, issueState, note }) {
    return this.setPhase({ taskId, phase, agent: 'github', role: 'person', note,
      force: issueState === 'closed', [GITHUB_ISSUE_STATE]: issueState });
  }

  /**
   * Another AI's verdict on the task's current work (in the review phase: the dev work).
   *   pass:    the work is accepted; a task waiting for review moves on (or to `then`).
   *   changes: accepted once the listed changes are made; it goes back to its author, who
   *            makes them and moves on without a second review.
   *   fail:    it goes back to its author to redo, and needs another review.
   */
  async review({ taskId, agent, verdict, note = '', then = null, force = false, reviewedSha: explicitSha = null, fromStaged = false, config = undefined }) {
    const cfg = this.effectiveConfig(config);
    const reviewCfg = safeReviewSettings(cfg);
    agent = normalizeName(agent, 'agent name');
    ({ note } = this.guardText([{ key: 'note', where: 'The review note', text: note }]).values);
    verdict = String(verdict || '').trim().toLowerCase();
    if (verdict === 'pass-with-changes') verdict = 'changes';
    if (!VERDICTS.includes(verdict)) throw new HubError(`The verdict is pass, changes (pass with changes) or fail, e.g. hub task review AH-0042 pass --agent ${agent}`);
    note = String(note || '').trim();
    if (verdict !== 'pass' && !note) throw new HubError(`Say what must change: --note "..." (the author sees it when it picks the task up).`);
    if (then) then = checkPhase(then);
    const now = this.now();
    const out = await this.outAgents(now);
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const r = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const phase = phaseOf(task);
      if (CLOSED_PHASES.includes(phase)) throw new HubError(`Task ${task.id} is already ${phase}.`);
      const pending = task.review || null;
      // A review job given a pull request copy must name the commit it reviewed, and can't pass a
      // pull request it couldn't read (AH-0190, AH-0114).
      const packet = task.run?.kind === 'review' && task.run.agent === agent ? task.run.packet : null;
      if (packet?.disabled && verdict === 'pass') {
        throw new HubError(`${task.id} links a pull request that this review couldn't read (reviewPacket.enabled is false), so it can't pass. Record changes or fail, and say why.`);
      }
      if (packet?.prs?.length && !noteNamesCommits(note, packet.prs.map((x) => x.sha))) {
        throw new HubError(`Name the commit you reviewed in the note: ${packet.prs.map((x) => x.sha.slice(0, 12)).join(', ')} (at least 12 characters of each).`);
      }
      const { work, author } = reviewWork(task);
      const stagedAuthorized = fromStaged && task.pendingReviewPost?.by === agent;
      const reviewers = await this.reviewerMap(tx, task.project);
      const restriction = stagedAuthorized ? null : this.reviewRestriction(task, agent, reviewers, out, now, reviewCfg, agentKindsSettings(cfg).kinds);
      const warnings = [];
      // --force is person-only (the command checks that): a person can record a verdict no AI may.
      if (restriction && !force) throw new HubError(`${restriction}\nIf no other AI can review it, the person can record the verdict themselves: hub task review ${task.id} ${verdict} --force (in a terminal, without --agent).`);
      if (author === agent) {
        warnings.push(`${agent} reviewed its own ${work} work (--force).`);
      } else if (restriction) {
        warnings.push(`${restriction} ${agent} recorded the verdict with --force.`);
      }
      const agentRef = this.col('agents').doc(agent);
      const breaker = (await tx.get(agentRef)).data()?.reviewBreaker;
      if (breaker && !breaker.open) tx.update(agentRef, { reviewBreaker: null });
      const packetSha = packet?.prs?.length ? packet.prs.map((x) => x.sha).filter(Boolean).join(',') : null;
      const queueSha = task.reviewQueue?.prs?.length ? task.reviewQueue.prs.map((x) => x.sha).filter(Boolean).join(',') : null;
      const ciSha = work === 'dev' && task.ci?.sha ? String(task.ci.sha) : null;
      const commitSha = explicitSha || packetSha || ciSha || queueSha || null;
      const commitKey = commitSha ? String(commitSha).toLowerCase() : null;
      const entry = { verdict, by: agent, at: now, note, author, ...(commitSha ? { sha: commitSha } : {}) };
      const lastReview = { ...entry, phase: work };
      const reviewedCommits = commitKey
        ? { ...(task.reviewedCommits || {}), [work]: { ...(task.reviewedCommits?.[work] || {}), [commitKey]: { by: agent, verdict, at: now } } }
        : null;
      const update = {
        [`reviews.${work}`]: entry, lastReview, updatedAt: now, review: null, ...END_RUN,
        ...(reviewedCommits ? { reviewedCommits } : {}),
        ...(task.askRun ? { askRun: FieldValue.delete() } : {}),
        ...(task.reviewQueue ? { reviewQueue: FieldValue.delete() } : {}),
        ...(task.reviewDropped ? { reviewDropped: FieldValue.delete() } : {}),
        ...(task.reviewNotice ? { reviewNotice: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}),
        ...(work === 'dev' && verdict !== 'pass' && task.githubReview ? { githubReview: FieldValue.delete() } : {}),
      };
      const metrics = recordTaskMetrics(task, {
        addReviewRounds: 1,
        reviewer: agent,
        reviewerVendor: vendorOf(agent),
        ...(verdict !== 'pass' ? { rejectionReason: { phase: work, by: agent, vendor: vendorOf(agent), verdict, reason: note, at: now.toISOString() } } : {}),
      }, { config: cfg, now });
      if (metrics) update.metrics = metrics;
      // Fails are counted per phase (reviews.<phase> is replaced each time); a pass clears the count.
      const fails = verdict === 'fail' ? (task.failCount?.[work] || 0) + 1 : verdict === 'pass' ? 0 : task.failCount?.[work] || 0;
      update[`failCount.${work}`] = fails ? fails : FieldValue.delete();
      // The author picks it up again unless it passed.
      if (verdict !== 'pass') Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null, returnedTo: author });
      tx.update(ref, update);
      this.logEvent(ref, { agent, role: 'reviewer', action: 'review', from: work, verdict, note }, tx);
      return { task, pending, work, phase, warnings, fails, commitSha };
    });
    const { task, pending, work, phase, warnings, fails, commitSha } = r;
    // When a phase reaches its fail-verdict limit the user decides what to do (AH-0013).
    if (fails >= reviewLimits(cfg).failVerdicts) {
      await this.addNote({
        title: `${task.id}'s ${work} work failed review ${fails} times: keep going, change the approach, or drop it?`,
        body: `"${task.title}" failed its ${work} review ${fails} times (latest by ${agent}: ${note}). Answer starting with "keep going" to try again, "drop it" to cancel the task, or say what to change.`,
        type: 'question', project: task.project, agent: 'hub', taskIds: [task.id], loop: { task: task.id, phase: work },
      });
      warnings.push(`${task.id} has failed its ${work} review ${fails} times, so the hub stopped working on it and asked the user what to do.`);
    }
    let moved = null;
    if (verdict === 'pass') {
      // A passed code review moves on by itself: along phases.bySize if configured, else runbook/deploy.
      const skipRunbook = phase === 'review' && !pending?.next && !then ? Boolean((await this.getProject(task.project))?.skipRunbook) : false;
      const to = pending?.next || then || nextPhaseForTask(task, phase, cfg, { skipRunbook });
      // The commit this review read (its review packet), so a CI hold is for that commit only.
      const reviewedSha = explicitSha || (task.run?.kind === 'review' && task.run.agent === agent ? (task.run.packet?.prs || []).map((x) => x.sha).filter(Boolean).join(',') || null : null) || commitSha;
      if (to && to !== phase) moved = await this.setPhase({ taskId: task.id, phase: to, agent, role: 'reviewer', note: 'review passed', byReviewer: true, reviewedSha, config: cfg });
    } else if (phase !== work) {
      // e.g. a code review (review phase) that isn't a pass sends the task back to dev.
      moved = await this.setPhase({ taskId: task.id, phase: work, agent, role: 'reviewer', note: `review: ${verdict}`, byReviewer: true, keepReview: verdict === 'changes', config: cfg });
    }
    const t = await this.getTask(task.id);
    return { ...t, verdict, reviewed: work, movedTo: moved && !moved.ciHeld ? moved.phase : null, warnings: [...warnings, ...(moved?.warnings || [])] };
  }

  /**
   * GH-355: drops a queued review without counting a failed run or tripping a review breaker
   * (because the pull request was merged, closed, or its head commit was already reviewed).
   */
  async dropQueuedReview(taskId, expectedRun, { state, pr, repo = null, number = null, sha = null, reason }) {
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const task = fromDoc(snap);
      if (expectedRun && task.run && !sameRun(task.run, expectedRun)) return false;
      const dropped = { state, pr, ...(repo ? { repo } : {}), ...(number ? { number } : {}), ...(sha ? { sha } : {}), reason: String(reason), at: now };
      const update = {
        run: null,
        review: null,
        reviewDropped: dropped,
        reviewNotice: { action: 'dropped', state, pr, reason: String(reason), at: now },
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.status === 'claimed' ? { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null } : {}),
        ...(task.github?.issue ? { githubDirty: true } : {}),
        updatedAt: now,
      };
      tx.update(ref, update);
      this.logEvent(ref, { agent: 'hub', role: 'reviewer', action: 'note', note: String(reason) }, tx);
      return true;
    });
  }

  /**
   * GH-355: re-queues an open review for a newer PR commit instead of reviewing old code.
   * Releases any pre-spawn lease without counting a failed run, and saves the reason for hub status.
   */
  async requeueReviewForCommit(taskId, expectedRun, { prs, changed, reason }) {
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const task = fromDoc(snap);
      if (expectedRun && task.run && !sameRun(task.run, expectedRun)) return false;
      const cleanPrs = (prs || []).map(({ url, repo, number, sha }) => ({ url, repo, number, sha }));
      const update = {
        run: null,
        reviewQueue: { prs: cleanPrs, at: now },
        reviewNotice: {
          action: 'requeued',
          pr: changed?.pr || cleanPrs[0]?.url || '',
          fromSha: changed?.fromSha || null,
          toSha: changed?.toSha || cleanPrs[0]?.sha || null,
          reason: String(reason),
          at: now,
        },
        ...(task.reviewDropped ? { reviewDropped: FieldValue.delete() } : {}),
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.status === 'claimed' ? { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null } : {}),
        updatedAt: now,
      };
      tx.update(ref, update);
      this.logEvent(ref, { agent: 'hub', role: 'reviewer', action: 'note', note: String(reason) }, tx);
      return true;
    });
  }

  /** GH-355: pins the PR head commits on `reviewQueue` when a review had no commit recorded yet. */
  async pinReviewQueue(taskId, prs) {
    if (!Array.isArray(prs) || !prs.length) return;
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const task = fromDoc(snap);
      if (task.reviewQueue?.prs?.length) return;
      tx.update(ref, { reviewQueue: { prs: prs.map(({ url, repo, number, sha }) => ({ url, repo, number, sha })), at: now } });
    });
  }

  /**
   * GH-355: records a validated review verdict in `pendingReviewPost` BEFORE posting to GitHub PRs,
   * leaving the review open until the comment is actually on the PR.
   */
  async stageReview({ taskId, agent, verdict, note = '', then = null, force = false, prs = [], sha = null, posting = true, config = undefined }) {
    const cfg = await this.configWithShared(config);
    const reviewCfg = safeReviewSettings(cfg);
    const limits = reviewLimits(cfg);
    agent = normalizeName(agent, 'agent name');
    ({ note } = this.guardText([{ key: 'note', where: 'The review note', text: note }]).values);
    verdict = String(verdict || '').trim().toLowerCase();
    if (verdict === 'pass-with-changes') verdict = 'changes';
    if (!VERDICTS.includes(verdict)) throw new HubError(`The verdict is pass, changes (pass with changes) or fail, e.g. hub task review AH-0042 pass --agent ${agent}`);
    note = String(note || '').trim();
    if (verdict !== 'pass' && !note) throw new HubError(`Say what must change: --note "..." (the author sees it when it picks the task up).`);
    if (then) then = checkPhase(then);
    const now = this.now();
    const out = await this.outAgents(now);
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const phase = phaseOf(task);
      if (CLOSED_PHASES.includes(phase)) throw new HubError(`Task ${task.id} is already ${phase}.`);
      const packet = task.run?.kind === 'review' && task.run.agent === agent ? task.run.packet : null;
      if (packet?.disabled && verdict === 'pass') {
        throw new HubError(`${task.id} links a pull request that this review couldn't read (reviewPacket.enabled is false), so it can't pass. Record changes or fail, and say why.`);
      }
      if (packet?.prs?.length && !noteNamesCommits(note, packet.prs.map((x) => x.sha))) {
        throw new HubError(`Name the commit you reviewed in the note: ${packet.prs.map((x) => x.sha.slice(0, 12)).join(', ')} (at least 12 characters of each).`);
      }
      const existing = task.pendingReviewPost;
      if (existing && existing.by !== agent && !force) {
        throw new HubError(`${existing.by}'s review verdict on ${task.id} is already recorded and waiting to post to GitHub.`);
      }
      if (existing && existing.by === agent && (existing.attempts || 0) >= limits.reviewFailedRuns && !force) {
        throw new HubError(`Posting ${agent}'s review of ${task.id} to GitHub already failed ${existing.attempts} ${existing.attempts === 1 ? 'time' : 'times'} (${existing.error || 'see hub status'}).`);
      }
      const { work, author } = reviewWork(task);
      const reviewers = await this.reviewerMap(tx, task.project);
      const restriction = this.reviewRestriction(task, agent, reviewers, out, now, reviewCfg, agentKindsSettings(cfg).kinds);
      if (restriction && !force) {
        throw new HubError(`${restriction}\nIf no other AI can review it, the person can record the verdict themselves: hub task review ${task.id} ${verdict} --force (in a terminal, without --agent).`);
      }
      const packetSha = packet?.prs?.length ? packet.prs.map((x) => x.sha).filter(Boolean).join(',') : null;
      const queueSha = task.reviewQueue?.prs?.length ? task.reviewQueue.prs.map((x) => x.sha).filter(Boolean).join(',') : null;
      const ciSha = work === 'dev' && task.ci?.sha ? String(task.ci.sha) : null;
      const resolvedSha = sha || packetSha || ciSha || queueSha || null;
      const priorPosted = new Map(
        existing && existing.by === agent && existing.verdict === verdict && existing.sha === resolvedSha
          ? (existing.prs || []).filter((p) => p.posted).map((p) => [p.url, p])
          : []
      );
      const pendingReviewPost = {
        verdict,
        by: agent,
        author,
        work,
        note,
        then: then || null,
        force: Boolean(force),
        sha: resolvedSha || null,
        prs: prs.map((p) => priorPosted.get(p.url) || { url: p.url, repo: p.repo, number: p.number, posted: false }),
        at: existing?.at || now,
        postingAt: posting ? now : null,
        attempts: existing?.by === agent ? (existing.attempts || 0) : 0,
        error: existing?.error || null,
      };
      tx.update(ref, { pendingReviewPost, updatedAt: now });
      return { ...task, pendingReviewPost };
    });
  }

  /**
   * GH-355: marks a staged review as actively posting to GitHub in a background pass so two passes
   * never post the same PR comment concurrently. Returns the staged entry, or null if unavailable.
   */
  async claimPendingReviewPost(taskId, { maxAttempts } = {}) {
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const task = fromDoc(snap);
      const p = task.pendingReviewPost;
      if (!p) return null;
      if (maxAttempts !== undefined && (p.attempts || 0) >= maxAttempts) return null;
      if (p.postingAt && now.getTime() - toDate(p.postingAt).getTime() < 2 * 60_000) return null;
      const next = { ...p, postingAt: now };
      tx.update(ref, { pendingReviewPost: next, updatedAt: now });
      return { task, pendingReviewPost: next };
    });
  }

  /** GH-355: finalizes a staged review once its PR comment is confirmed on GitHub. */
  async completePendingReview({ taskId, prs = null, config = undefined }) {
    const task = await this.getTask(taskId);
    const p = task.pendingReviewPost;
    if (!p) throw new HubError(`Task ${task.id} has no staged review waiting to post.`);
    return this.review({
      taskId: task.id,
      agent: p.by,
      verdict: p.verdict,
      note: p.note,
      then: p.then,
      force: Boolean(p.force),
      reviewedSha: p.sha || null,
      fromStaged: true,
      config,
    });
  }

  /**
   * GH-355: records a failed attempt to post a staged review comment to GitHub. Leaves the review
   * open so it is retried up to review.retries times without re-running the AI on the same commit.
   */
  async failPendingReviewPost({ taskId, error, prs = null, config = undefined }) {
    const cfg = await this.configWithShared(config);
    const limits = reviewLimits(cfg);
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const task = fromDoc(snap);
      const p = task.pendingReviewPost;
      if (!p) return null;
      const attempts = (p.attempts || 0) + 1;
      const updatedPending = {
        ...p,
        ...(Array.isArray(prs) ? { prs } : {}),
        postingAt: null,
        attempts,
        error: String(error || 'GitHub post failed'),
      };
      const stopped = attempts >= limits.reviewFailedRuns;
      const update = {
        run: null,
        pendingReviewPost: updatedPending,
        ...(task.status === 'claimed' && task.claimedBy === p.by
          ? { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null } : {}),
        ...(stopped && task.github?.issue ? { githubDirty: true } : {}),
        updatedAt: now,
      };
      tx.update(ref, update);
      const note = stopped
        ? `Automatic dispatch stopped: ${taskStopReason({ ...task, ...update }, limits)}.`
        : `${p.by}'s review verdict on ${task.id} was saved, but posting to GitHub failed (${updatedPending.error}); leaving the review open to retry.`;
      this.logEvent(ref, { agent: 'hub', role: 'reviewer', action: 'note', note }, tx);
      return { ...task, ...update, stopped };
    });
  }

  /**
   * GH-350: records the automatic tests (CI) on a task's pull request, as read from GitHub on a
   * computer signed in to it (hub task ci, hub github sync): { pr, sha, state, failing, pending, total }.
   * workflows.requireCi reads it when the task leaves test or moves past review.
   */
  async recordCi({ taskId, ci }) {
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const now = this.now();
    const value = {
      pr: String(ci.pr), sha: String(ci.sha || ''), state: ci.state,
      failing: (ci.failing || []).map(String).slice(0, 20), pending: (ci.pending || []).map(String).slice(0, 20),
      total: Number(ci.total) || 0, at: now,
      ...(ci.none?.length ? { none: ci.none.map(String).slice(0, 10) } : {}),
    };
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const changed = task.ci?.state !== value.state || task.ci?.sha !== value.sha || task.ci?.pr !== value.pr;
      tx.update(ref, { ci: value, ...(changed ? { updatedAt: now } : {}) });
      if (changed) this.logEvent(ref, { agent: 'github', role: 'tests', action: 'ci', note: ciSummary(value) }, tx);
      return { ...task, ci: value, ciChanged: changed };
    }).then(async (task) => {
      // A passed review waiting for the tests (ciHold) moves on once they pass, or back to code.
      const hold = task.ciHold;
      if (!hold) return task;
      if (!safeWorkflowSettings(await this.configWithShared()).requireCi) return { ...(await this.releaseCiHold({ taskId: task.id })), ciChanged: task.ciChanged };
      // Codex review of PR 358: new commits since the review need a review of their own.
      const heads = value.sha.split(',').filter(Boolean);
      const newer = Boolean(hold.sha && heads.length && String(hold.sha).split(',').some((x) => !heads.includes(x)));
      if (!newer && !['passing', 'failing'].includes(value.state)) return task;
      const passed = !newer && value.state === 'passing';
      // A GitHub approval can be dismissed without a new commit, so passing tests don't release its
      // hold here: the next GitHub review check (hub github sync) moves it on with a fresh verdict.
      if (passed && hold.source === 'github') return task;
      const why = newer
        ? `the pull request has new commits (${heads.map((x) => x.slice(0, 7)).join(', ')}) since the review passed at ${String(hold.sha).split(',').map((x) => x.slice(0, 7)).join(', ')}, so they need a review of their own`
        : passed ? 'the automatic tests (CI) passed' : `the automatic tests (CI) failed after the review passed: ${value.failing.join(', ') || 'see the pull request'}`;
      try {
        const moved = await this.setPhase({
          taskId: task.id, phase: passed ? hold.next : 'dev', agent: hold.by, role: 'reviewer', byReviewer: true, note: why,
        });
        return { ...moved, ciChanged: task.ciChanged, movedTo: moved.ciHeld || moved.waitingReview ? null : moved.phase };
      } catch (e) {
        if (!(e instanceof HubError)) throw e;
        return { ...task, warnings: [`${task.id} couldn't move on after the tests: ${e.message}`] };
      }
    });
  }

  /**
   * Codex review of PR 358: once workflows.requireCi is off, a passed review that was waiting for
   * the tests (task.ciHold) moves on to where it was going. Does nothing while the check is on.
   */
  async releaseCiHold({ taskId }) {
    const task = await this.getTask(taskId);
    if (!task.ciHold) return task;
    if (safeWorkflowSettings(await this.configWithShared()).requireCi) return task;
    if (task.ciHold.source === 'github') {
      // A GitHub approval is checked afresh before it moves anything: drop the hold, and the next
      // GitHub review check (hub github sync) moves the task on if the approval still stands.
      const ref = this.col('tasks').doc(task.id);
      await this.db.runTransaction(async (tx) => {
        tx.update(ref, { ciHold: FieldValue.delete(), updatedAt: this.now() });
        this.logEvent(ref, { agent: 'hub', role: 'reviewer', action: 'note', note: 'workflows.requireCi was turned off; the GitHub approval is checked again before the task moves on' }, tx);
      });
      return { ...task, ciHold: undefined, movedTo: null };
    }
    try {
      const moved = await this.setPhase({
        taskId: task.id, phase: task.ciHold.next, agent: task.ciHold.by, role: 'reviewer', byReviewer: true,
        note: 'workflows.requireCi was turned off, so the passed review moves it on',
      });
      return { ...moved, movedTo: moved.ciHeld || moved.waitingReview ? null : moved.phase };
    } catch (e) {
      if (!(e instanceof HubError)) throw e;
      return { ...task, warnings: [`${task.id} couldn't move on: ${e.message}`] };
    }
  }

  /**
   * Evaluates and records a GitHub PR review (AH-0252, AH-0262) for a task's linked PR, and updates
   * pilot metrics when pilot.metrics is enabled. Counts for the review gate only when
   * review.acceptGithubReview is true, the reviewer's vendor differs from the builder's, the review
   * matches the PR head commit, and the PR is merged or approved. Clears any previously saved
   * task.githubReview when re-evaluation no longer qualifies.
   */
  async recordGithubPrReview({ taskId, pr, reviews = [], checkRuns = [], statuses = [], config = undefined }) {
    const cfg = this.effectiveConfig(config);
    const reviewCfg = safeReviewSettings(cfg);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    const outcome = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const evaluation = evaluateGithubPrReview({ task, pr, reviews, config: cfg });
      const update = {};
      const clearedReview = !evaluation.accepted && Boolean(task.githubReview) && reviewCfg.acceptGithubReview;
      if (evaluation.accepted) {
        update.githubReview = evaluation.review;
      } else if (clearedReview) {
        update.githubReview = FieldValue.delete();
      }
      const ciFailures = countCiFailures(checkRuns, statuses);
      const metrics = recordTaskMetrics(task, {
        prLink: pr?.html_url || pr?.url || prLinks(task)[0]?.url || null,
        ...(pr?.merged_at ? { mergedAt: pr.merged_at } : {}),
        ...(checkRuns.length || statuses.length ? { ciFailures } : {}),
        ...(evaluation.stats.reviewRounds ? { reviewRounds: evaluation.stats.reviewRounds } : {}),
        ...(evaluation.stats.rejectionReasons.length ? { rejectionReasons: evaluation.stats.rejectionReasons } : {}),
        ...(evaluation.accepted ? { reviewer: evaluation.review.by, reviewerVendor: evaluation.review.vendor } : {}),
      }, { config: cfg, now });
      if (metrics) update.metrics = metrics;
      const changedReview = evaluation.accepted && JSON.stringify(task.githubReview || null) !== JSON.stringify(evaluation.review);
      // Codex review of PR 358: an approval that no longer stands no longer waits to move the task on.
      const droppedHold = !evaluation.accepted && task.ciHold?.source === 'github';
      if (droppedHold) update.ciHold = FieldValue.delete();
      if (Object.keys(update).length) {
        update.updatedAt = now;
        tx.update(ref, update);
      }
      if (changedReview) {
        const statusText = evaluation.review.merged ? 'PR merged' : 'PR approved';
        this.logEvent(ref, {
          agent: evaluation.review.by,
          role: 'reviewer',
          action: 'review',
          from: 'dev',
          verdict: 'pass',
          note: `GitHub PR review (${evaluation.review.vendor}, ${statusText})`,
        }, tx);
      } else if (clearedReview) {
        this.logEvent(ref, {
          agent: 'github',
          role: 'reviewer',
          action: 'note',
          note: `cleared saved GitHub PR review (${evaluation.reason})`,
        }, tx);
      }
      if (droppedHold) {
        this.logEvent(ref, { agent: 'github', role: 'reviewer', action: 'note', note: `the GitHub approval no longer stands (${evaluation.reason}), so the task no longer waits to move on to ${task.ciHold.next}` }, tx);
      }
      return { task, evaluation, changedReview, clearedReview };
    });
    let movedTo = null;
    if (outcome.evaluation.accepted && !CLOSED_PHASES.includes(phaseOf(outcome.task))) {
      const phase = phaseOf(outcome.task);
      const pending = outcome.task.review;
      const skipRunbook = phase === 'review' && !pending?.next ? Boolean((await this.getProject(outcome.task.project))?.skipRunbook) : false;
      const to = outcome.task.ciHold?.next || (pending?.phase === 'dev' ? pending.next : (phase === 'review' ? nextPhaseForTask(outcome.task, phase, cfg, { skipRunbook }) : null));
      if (to && to !== phase) {
        const moved = await this.setPhase({
          taskId: outcome.task.id,
          phase: to,
          agent: outcome.evaluation.review.by,
          role: 'reviewer',
          note: 'cross-vendor GitHub PR review accepted',
          byReviewer: true,
          reviewedSha: outcome.evaluation.review.commit || null,
          reviewSource: 'github',
          config: cfg,
        });
        movedTo = moved.ciHeld ? null : moved.phase;
      }
    }
    return { ...outcome.evaluation, task: await this.getTask(outcome.task.id), movedTo, cleared: outcome.clearedReview };
  }

  /**
   * Which AI reviews which phase's work in a project, e.g. { planning: 'antigravity', spec: 'antigravity' }.
   * An empty name clears that phase (any other AI reviews it). Returns the project's reviewers.
   */
  async setReviewers(project, map) {
    project = normalizeName(project, 'project');
    const ref = this.col('projects').doc(project);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : {};
      const cur = { ...(data.reviewers || {}) };
      for (const [ph, who] of Object.entries(map)) {
        const p = checkPhase(ph);
        if (!GATED.includes(p)) throw new HubError(`The ${p} phase has no work of its own to review. Phases with reviews: ${GATED.join(', ')}.`);
        if (String(who || '').trim()) cur[p] = normalizeName(who, 'agent name');
        else delete cur[p];
      }
      tx.set(ref, { ...data, name: project, reviewers: cur, updatedAt: this.now() });
      return cur;
    });
  }

  /** The chosen reviewers of one project (or every project), as { project: { phase: agent } }. */
  async reviewerMap(tx, project) {
    if (project) {
      const snap = await tx.get(this.col('projects').doc(project));
      return { [project]: (snap.exists && snap.data().reviewers) || {} };
    }
    const snap = await tx.get(this.col('projects'));
    return Object.fromEntries(snap.docs.map((d) => [d.id, d.data().reviewers || {}]));
  }

  /**
   * Turns a project's review gates on, or off for `by`, the person who turned them off (AH-0167:
   * hub task gates off is person-only; the command checks that before calling this).
   */
  async setGates(project, on, { by = null } = {}) {
    project = normalizeName(project, 'project');
    if (!on && !by) throw new HubError('Only a person can turn review gates off (hub task gates off, run by them in a terminal).');
    const fields = on ? { gates: true, gatesOffBy: FieldValue.delete(), gatesOffAt: FieldValue.delete() }
      : { gates: false, gatesOffBy: normalizeName(by, 'name'), gatesOffAt: this.now() };
    await this.col('projects').doc(project).set({ name: project, ...fields, updatedAt: this.now() }, { merge: true });
    return Boolean(on);
  }

  /** Turns the automated loop on or off for a project (off by default: opt-in). */
  async setLoop(project, on) {
    project = normalizeName(project, 'project');
    await this.col('projects').doc(project).set({ name: project, loop: Boolean(on), updatedAt: this.now() }, { merge: true });
    return Boolean(on);
  }

  /** Change triage priority, including on tasks still waiting for approval. */
  async setPriority({ taskId, priority, agent = 'user', role = null, note = '' }) {
    priority = checkPriority(priority);
    agent = normalizeName(agent, 'agent name');
    note = String(note || '').trim();
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: note }]).values);
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const phase = phaseOf(task);
      if (CLOSED_PHASES.includes(phase)) throw new HubError(`Task ${task.id} is already ${phase}.`);
      const previous = task.priority ?? 2;
      if (priority === previous) return { ...task, priority, changed: false };

      const project = await tx.get(this.col('projects').doc(task.project));
      const update = { priority, updatedAt: this.now() };
      if (project.data()?.github?.repo) {
        update.githubDirty = true;
        update.priorityLabelPending = true;
      }
      tx.update(ref, update);
      this.logEvent(ref, {
        agent, role: role || task.claimedRole || PHASE_ROLES[phase] || null, action: 'priority',
        note: `P${previous} -> P${priority}${note ? `: ${note}` : ''}`,
      }, tx);
      return { ...task, ...update, changed: true };
    });
  }

  /** Notes only ever warn about local paths (they record what happened). */
  async addTaskNote({ taskId, agent, role = null, note, localPaths = undefined }) {
    agent = normalizeName(agent, 'agent name');
    note = String(note || '').trim();
    if (!note) throw new HubError('What should the note say? e.g. hub task note AH-0042 "Found the cause" --agent claude');
    const guarded = this.guardText([{ key: 'note', where: 'The note', text: note }]);
    note = guarded.values.note;
    const task = await this.getTask(taskId);
    const localPathWarnings = checkLocalPaths([{ where: 'The note', text: note, mode: 'prose' }], localPaths ?? localPathSettings(readConfig()), { mayRefuse: false });
    const ref = this.col('tasks').doc(task.id);
    await ref.update({ updatedAt: this.now() });
    await this.logEvent(ref, { agent, role: role || task.claimedRole || PHASE_ROLES[phaseOf(task)], action: 'note', note });
    return { ...task, ...(localPathWarnings.length ? { localPathWarnings } : {}), ...(guarded.notes.length ? { guardNotes: guarded.notes } : {}) };
  }

  /** Attaches a link to a task (spec, pr, runbook, deploy, ... or any name). */
  async linkTask({ taskId, kind, url, agent = 'user', builder = null, builderVendor = null, queuedPrs = null, localPaths = undefined, config = undefined }) {
    const cfg = this.effectiveConfig(config);
    kind = normalizeName(kind, 'link name');
    url = String(url || '').trim();
    if (!url) throw new HubError('Which link? e.g. hub task link AH-0042 pr https://github.com/...');
    const guarded = this.guardText([{ key: 'url', where: `The ${kind} link`, text: url }]);
    url = guarded.values.url;
    const task = await this.getTask(taskId);
    const localPathWarnings = checkLocalPaths([{ where: `The ${kind} link`, text: url, mode: 'link' }], localPaths ?? localPathSettings(cfg));
    const normalizedAgent = normalizeName(agent, 'agent name');
    const isPr = kind === 'pr' || prLinks({ links: { [kind]: url } }).length > 0;
    const builderPatch = {};
    if (isPr) {
      const resolvedBuilder = builder ? normalizeName(builder, 'builder name') : (!task.builder && vendorOf(normalizedAgent) ? normalizedAgent : null);
      if (resolvedBuilder) {
        builderPatch.builder = resolvedBuilder;
        const v = builderVendor ? normalizeName(builderVendor, 'vendor name') : vendorOf(resolvedBuilder);
        if (v) builderPatch.builderVendor = v;
      } else if (builderVendor) {
        builderPatch.builderVendor = normalizeName(builderVendor, 'vendor name');
      }
    }
    const now = this.now();
    const nextLinks = { ...(task.links || {}), [kind]: url };
    const prChanged = isPr && task.links?.[kind] !== url;
    const reviewPatch = {};
    if (isPr) {
      if (task.reviewDropped) reviewPatch.reviewDropped = FieldValue.delete();
      if (task.reviewNotice && prChanged) reviewPatch.reviewNotice = FieldValue.delete();
      if (task.pendingReviewPost && prChanged) reviewPatch.pendingReviewPost = FieldValue.delete();
      if (task.reviewRetry && prChanged) reviewPatch.reviewRetry = FieldValue.delete();
      if (Array.isArray(queuedPrs) && queuedPrs.length) {
        reviewPatch.reviewQueue = { prs: queuedPrs.map(({ url: u, repo, number, sha }) => ({ url: u, repo, number, sha })), at: now };
      } else if (prChanged && task.reviewQueue) {
        reviewPatch.reviewQueue = FieldValue.delete();
      }
      if (prChanged && task.prBookmark) reviewPatch.prBookmark = FieldValue.delete();
    }
    const metrics = recordTaskMetrics(
      { ...task, ...builderPatch, links: nextLinks },
      { ...(isPr ? { prLink: url } : {}), ...builderPatch },
      { config: cfg, now },
    );
    const ref = this.col('tasks').doc(task.id);
    await ref.update({ [`links.${kind}`]: url, ...builderPatch, ...reviewPatch, ...(metrics ? { metrics } : {}), updatedAt: now });
    await this.logEvent(ref, { agent: normalizedAgent, role: null, action: 'link', note: `${kind}: ${url}` });
    const baseTask = { ...task };
    for (const k of ['reviewDropped', 'reviewNotice', 'pendingReviewPost', 'reviewRetry', 'reviewQueue', 'prBookmark']) {
      if (reviewPatch[k] && !(k === 'reviewQueue' && reviewPatch.reviewQueue?.prs)) delete baseTask[k];
    }
    return {
      ...baseTask,
      ...builderPatch,
      ...(reviewPatch.reviewQueue?.prs ? { reviewQueue: reviewPatch.reviewQueue } : {}),
      ...(metrics ? { metrics } : {}),
      links: nextLinks,
      ...(localPathWarnings.length ? { localPathWarnings } : {}),
      ...(guarded.notes.length ? { guardNotes: guarded.notes } : {}),
    };
  }

  /** Open tasks plus recently finished ones, grouped by phase. */
  async board({ project, all = false } = {}) {
    const [open, done] = await Promise.all([this.openTasks(all ? undefined : project), this.doneTasks({ project: all ? undefined : project, limit: 10 })]);
    const groups = Object.fromEntries(PHASES.map((p) => [p, []]));
    for (const t of [...open, ...done]) groups[phaseOf(t)].push(t);
    return groups;
  }

  async getTask(id) {
    const snap = await this.col('tasks').doc(String(id).trim()).get();
    if (!snap.exists) throw new HubError(`There's no task "${id}". Run hub tasks to see the list.`);
    return fromDoc(snap);
  }

  /**
   * All open (todo + claimed) tasks, optionally for one project, sorted. Served from the live view
   * when this process keeps one (see startLiveViews), unless fresh is set.
   */
  async openTasks(project, { fresh = false } = {}) {
    const docs = (!fresh && this.liveDocs('openTasks')) || (await this.col('tasks').where('status', 'in', OPEN).get()).docs;
    let tasks = docs.map(fromDoc);
    if (project) tasks = tasks.filter((t) => t.project === project);
    return tasks.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'claimed' ? -1 : 1;
      return compareTasks(a, b);
    });
  }

  /** GH-353: tasks closed (done or cancelled) from `from` up to `to`, by doneAt. */
  async closedTasksBetween({ from, to, project = null }) {
    const snap = await this.col('tasks').where('doneAt', '>=', from).where('doneAt', '<', to).get();
    let tasks = snap.docs.map(fromDoc).filter((t) => t.status === 'done');
    if (project) tasks = tasks.filter((t) => t.project === project);
    return tasks;
  }

  /** GH-353: the record of a monthly report (reports/<key>), or null. */
  async getReport(key) {
    const snap = await this.col('reports').doc(key).get();
    return snap.exists ? snap.data() : null;
  }

  /**
   * GH-353: claims a monthly report once for every computer: true for the one call that created
   * reports/<key>, false when another got there first.
   */
  async claimReport(key, fields = {}) {
    try {
      await this.col('reports').doc(key).create({ ...fields, claimedAt: this.now() });
      return true;
    } catch (e) {
      if (e.code === 6 || /already exists/i.test(e.message)) return false;
      throw e;
    }
  }

  async updateReport(key, fields) {
    await this.col('reports').doc(key).update({ ...fields, updatedAt: this.now() });
  }

  async dropReport(key) {
    await this.col('reports').doc(key).delete();
  }

  /**
   * GH-353: open monthly review tasks with a job running on them, or claimed: { task, live, agent }.
   * While one runs, AIs can't change shared settings (the review only suggests).
   */
  async activeReportTasks() {
    const now = this.now();
    return (await this.openTasks()).filter((t) => t.report).map((t) => ({
      task: t, live: Boolean(t.run && this.liveRun(t.run, now)), agent: t.run?.agent || t.claimedBy || null,
    })).filter((r) => r.live || r.task.claimedBy);
  }

  async doneTasks({ project, limit = 20 } = {}) {
    const snap = await this.col('tasks').orderBy('doneAt', 'desc').limit(project ? 300 : limit).get();
    let tasks = snap.docs.map(fromDoc).filter((t) => t.status === 'done');
    if (project) tasks = tasks.filter((t) => t.project === project);
    return tasks.slice(0, limit);
  }

  reviewRestriction(task, agent, reviewers, out, now, reviewCfg = null, kinds = null) {
    const info = reviewWork(task);
    if (info.author === agent) {
      return `${agent} did the ${info.work} work on ${task.id}, so a different AI should review it.`;
    }
    kinds ||= agentKindsSettings(this.effectiveConfig()).kinds;
    const notReviewer = kindRefusal(agent, 'review', kinds);
    if (notReviewer) return `${notReviewer}, so it can't review ${task.id}.`;
    // GH-351: a different company always reviews code; review.crossVendor only covers other steps' work.
    if (reviewCfg?.crossVendor !== false || info.work === 'dev') {
      const check = crossVendorCheck({
        builder: info.author || (info.work === 'dev' ? builderOf(task) : null),
        builderVendor: info.authorVendor,
        builderVendors: info.authorVendors,
        reviewer: agent,
        reviewerVendor: reviewerVendorOf(task, agent),
        customMap: reviewCfg?.githubReviewerVendors,
      });
      if (check.sameVendor) {
        const onModel = task.run?.agent === agent && task.run.model ? ` (on ${task.run.model})` : '';
        const viaModel = check.builderVendor !== check.reviewerVendor ? ` (some of that work was done on ${check.reviewerVendor}'s models)` : '';
        return `${agent}${onModel} shares the ${check.reviewerVendor} vendor with ${info.author || builderOf(task) || 'the builder'} on ${task.id}${viaModel}, so a reviewer from a different vendor is required.`;
      }
    }
    const chosen = preferredReviewer(info, reviewers[task.project], out, kinds);
    if (!chosen || chosen === agent) return null;
    // Dispatch can assign a fallback when the chosen reviewer cannot run on this computer.
    const run = task.run;
    if (run?.kind === 'review' && run.agent === agent && this.liveRun(run, now)) return null;
    return `${chosen} is the configured reviewer for the ${info.work} work on ${task.id}.`;
  }

  /** A person approves a task (e.g. one imported from GitHub, or scope='deploy' to deploy it) so the hub can work on it. */
  async approveTask({ taskId, scope = null, by = 'user', note = '' }) {
    by = normalizeName(by, 'name');
    note = String(note || '').trim();
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: note }]).values);
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId || '').trim() || '_');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
      const task = fromDoc(snap);
      const phase = phaseOf(task);
      if (CLOSED_PHASES.includes(phase)) throw new HubError(`Task ${task.id} is already ${phase}.`);
      if (scope === 'deploy') {
        if (phase !== 'deploy') throw new HubError(`Task ${task.id} is in the ${phase} phase, not deploy. Approve deploy once it is ready to deploy.`);
        const alreadyApproved = Boolean(task.deployApprovedBy);
        const update = { deployApprovedBy: by, deployApprovedAt: now, updatedAt: now };
        tx.update(ref, update);
        this.logEvent(ref, { agent: by, role: 'person', action: 'approved', note: note ? `deploy: ${note}` : 'deploy' }, tx);
        return { ...task, ...update, scope: 'deploy', alreadyApproved };
      }
      const alreadyApproved = !approvalReason(task);
      const update = { approvedBy: by, approvedAt: now, githubNeedsApproval: null, updatedAt: now };
      tx.update(ref, update);
      this.logEvent(ref, { agent: by, role: 'person', action: 'approved', note }, tx);
      return { ...task, ...update, alreadyApproved };
    });
  }

  /** Picks what `agent` should work on next from a list of open tasks. */
  pickNext(tasks, agent, project, now = this.now(), out = new Set(), reviewers = {}, role = null, { route = null, review = null, kinds = null, breakers = new Set() } = {}) {
    const needsReviewer = (t) => Boolean(t.review) || phaseOf(t) === 'review' || role === 'reviewer';
    kinds ||= agentKindsSettings(this.effectiveConfig()).kinds;
    // AH-0191: never offered a job of a kind this AI's agents.<ai>.kinds leaves out.
    const jobType = (t) => (needsReviewer(t) ? 'review' : t.returnedTo === agent ? 'rework' : 'work');
    const mayTake = (t) => !kindRefusal(agent, jobKindOf(t, jobType(t)), kinds);
    // GH-355: a dropped review, a review whose verdict is already saved and waiting to post to GitHub,
    // or a review queued to retry once with the AI that started it is never offered to a second AI.
    const heldReview = (t) => Boolean(
      t.reviewDropped
      || t.pendingReviewPost
      || (needsReviewer(t) && retryHeldFor(t, agent, out, breakers))
    );
    // Not offered: an unapproved task from GitHub, a deploy waiting for the user's OK, another AI's live lease, cloud-build tasks, or one waiting on the user.
    const inScope = (project ? tasks.filter((t) => t.project === project) : tasks)
      .filter((t) => !(route && isCloudBuildTask(t, route)))
      .filter((t) => !heldReview(t))
      .filter((t) => !needsApproval(t) && !needsDeployApproval(t) && !(t.waitingOn?.length) && !(t.run && t.run.agent !== agent && this.liveRun(t.run, now)))
      .filter(mayTake)
      .filter((t) => !needsReviewer(t) || !this.reviewRestriction(t, agent, reviewers, out, now, review, kinds));
    const mine = inScope.filter((t) => t.status === 'claimed' && t.claimedBy === agent).sort(compareTasks);
    if (mine.length) return mine[0];
    // Whose work it is: the AI a review sent it back to, else the AI the job was sent to.
    const workerOf = (t) => t.returnedTo || t.assignee || null;
    // Work for a particular AI is only for it (unless it's out of usage).
    // ...nor if that AI's agents.<ai>.kinds doesn't let it take the job (AH-0191): then anyone may.
    const forOthers = (t) => {
      if (needsReviewer(t)) return false;
      const who = workerOf(t);
      return Boolean(who && who !== agent && !out.has(who)
        && !kindRefusal(who, jobKindOf(t, t.returnedTo === who ? 'rework' : 'work'), kinds));
    };
    const assigned = inScope.filter((t) => (t.status === 'todo' || this.isStale(t, now)) && !needsReviewer(t) && workerOf(t) === agent).sort(compareTasks);
    if (assigned.length) return assigned[0];
    // Work left claimed by an AI that ran out of usage comes first: that's what "continue" means.
    const stranded = inScope.filter((t) => t.status === 'claimed' && t.claimedBy !== agent && out.has(t.claimedBy) && !forOthers(t)).sort(compareTasks);
    if (stranded.length) return stranded[0];
    const available = inScope.filter((t) => (t.status === 'todo' || this.isStale(t, now)) && !forOthers(t)).sort((a, b) => {
      const ra = a.returnedTo === agent ? 0 : 1;
      const rb = b.returnedTo === agent ? 0 : 1;
      return ra - rb || compareTasks(a, b);
    });
    return available[0] || null;
  }

  /**
   * Claims a task for `agent` (safe if two agents try at once).
   * With no taskId: resumes the agent's own task, else takes the next available one.
   * Returns the task, or null if there's nothing to do.
   */
  async claim({ agent, project, taskId, force = false, role = null, config = undefined }) {
    const cfg = this.effectiveConfig(config);
    const reviewCfg = safeReviewSettings(cfg);
    const kinds = agentKindsSettings(cfg).kinds;
    const routeCfg = safeRouteSettings(cfg);
    agent = normalizeName(agent, 'agent name');
    const now = this.now();
    const out = await this.outAgents(now);
    const breakers = new Set((await this.reviewBreakers()).keys());
    return this.db.runTransaction(async (tx) => {
      let ref;
      let task;
      if (taskId) {
        ref = this.col('tasks').doc(String(taskId).trim());
        const snap = await tx.get(ref);
        if (!snap.exists) throw new HubError(`There's no task "${taskId}". Run hub tasks to see the list.`);
        task = fromDoc(snap);
        if (task.status === 'done') throw new HubError(`Task ${task.id} is already done.`);
        requireApprovals(task, { allowDeployReview: true });
        if (task.reviewDropped && !force) {
          throw new HubError(`Task ${task.id}'s review was dropped (${task.reviewDropped.reason}).`);
        }
        if (task.pendingReviewPost && task.pendingReviewPost.by !== agent && !force) {
          throw new HubError(`${task.pendingReviewPost.by}'s review verdict on ${task.id} is already recorded and waiting to post to GitHub.`);
        }
        if (task.review || phaseOf(task) === 'review' || role === 'reviewer') {
          if (retryHeldFor(task, agent, out, breakers) && !force) {
            throw new HubError(`${task.reviewRetry.agent}'s review of ${task.id} ended early and is queued to retry with ${task.reviewRetry.agent}.`);
          }
          const reviewers = await this.reviewerMap(tx, task.project);
          const restriction = this.reviewRestriction(task, agent, reviewers, out, now, reviewCfg, kinds);
          if (restriction) throw new HubError(restriction);
        } else {
          const refused = kindRefusal(agent, jobKindOf(task, task.returnedTo === agent ? 'rework' : 'work'), kinds);
          if (refused) throw new HubError(`${refused}, so it can't take ${task.id}. Hand it off: hub handoff --agent ${agent} --summary "..." --next "..." (say why).`);
        }
        if (task.run && task.run.agent !== agent && this.liveRun(task.run, now) && !force) {
          throw new HubError(`The hub started ${task.run.agent} on ${task.id} (${task.run.kind || 'work'}) and it's still running. Pick another task, or add --force if you're sure it has stopped.`);
        }
        if (task.status === 'claimed' && task.claimedBy !== agent && !this.isStale(task, now) && !out.has(task.claimedBy) && !force) {
          throw new HubError(
            `Task ${task.id} is being worked on by ${task.claimedBy} (claimed ${task.claimedAt?.toISOString()}).\n` +
              'Pick another task, or add --force if you are sure that agent has stopped.'
          );
        }
      } else {
        const snap = await tx.get(this.col('tasks').where('status', 'in', OPEN));
        const reviewers = await this.reviewerMap(tx, project);
        task = this.pickNext(snap.docs.map(fromDoc), agent, project, now, out, reviewers, role, { route: routeCfg, review: reviewCfg, kinds, breakers });
        if (!task) return null;
        ref = this.col('tasks').doc(task.id);
      }
      const resumed = task.status === 'claimed' && task.claimedBy === agent;
      const tookOverFrom = task.status === 'claimed' && task.claimedBy !== agent ? task.claimedBy : null;
      const fromOut = tookOverFrom && out.has(tookOverFrom);
      const phase = phaseOf(task);
      const reviewing = Boolean(task.review) || (role === 'reviewer' && phase !== 'review');
      const asRole = role || (resumed && task.claimedRole) || (reviewing ? 'reviewer' : PHASE_ROLES[phase]);
      const builderPatch = {};
      if (!resumed && !reviewing && phase === 'dev') {
        builderPatch.builder = agent;
        const v = vendorOf(agent);
        if (v) builderPatch.builderVendor = v;
      }
      const update = resumed
        ? { updatedAt: now, claimedRole: asRole }
        : { status: 'claimed', claimedBy: agent, claimedAt: now, claimedRole: asRole, updatedAt: now, ...(reviewing ? {} : { [`workedBy.${phase}`]: agent }), ...builderPatch };
      if (!resumed && task.returnedTo === agent) update.returnedTo = null;
      const metrics = recordTaskMetrics({ ...task, ...builderPatch }, { startedAt: now, phase, ...builderPatch }, { config: cfg, now });
      if (metrics) update.metrics = metrics;
      tx.update(ref, update);
      if (!resumed) {
        this.logEvent(ref, { agent, role: asRole, action: tookOverFrom ? 'took-over' : 'claimed', note: tookOverFrom ? `from ${tookOverFrom}${fromOut ? ' (out of usage)' : ''}` : '' }, tx);
      }
      const workedBy = { ...(task.workedBy || {}), ...(resumed || reviewing ? {} : { [phase]: agent }) };
      const { [`workedBy.${phase}`]: _drop, ...plain } = update;
      return { ...task, ...plain, workedBy, phase, resumed, tookOverFrom, fromOut };
    });
  }

  /**
   * Finishes a task. Review gates apply as for any move to done: with the project's gates on,
   * unreviewed work waits for a review instead (the summary is kept, and
   * the task is done by itself once the review passes; force skips the gate). Returns the task
   * plus warnings, and waitingReview when it's waiting.
   */
  async done({ taskId, agent, summary = '', force = false, queuedPrs = null, config = undefined }) {
    const cfg = await this.configWithShared(config);
    agent = normalizeName(agent, 'agent name');
    ({ summary } = this.guardText([{ key: 'summary', where: 'The summary', text: summary }]).values);
    if (!taskId) throw new HubError('Which task? e.g. hub done t-abc12 --agent claude --summary "..."');
    const now = this.now();
    const ref = this.col('tasks').doc(String(taskId).trim());
    summary = String(summary || '');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no task "${taskId}".`);
      const task = fromDoc(snap);
      if (task.status === 'done') throw new HubError(`Task ${task.id} was already marked done by ${task.doneBy}.`);
      requireApprovals(task);
      const proj = await tx.get(this.col('projects').doc(task.project));
      const gatesOn = gatesEnabled(proj.exists ? proj.data() : null);
      const from = phaseOf(task);
      const warnings = [];
      // GH-349: a task with a workflow can't finish with steps still to do (unless the person forces it).
      if (this.stepMove(task, from, 'done', force, warnings) !== 'done') throw new HubError(`${task.id} can't finish yet.`);
      this.ciCheck(task, from, 'done', { force, settings: safeWorkflowSettings(cfg) });
      const held = this.gateMove(tx, ref, task, { to: 'done', agent, role: task.claimedRole || PHASE_ROLES[from] || null, note: summary, now, force, gatesOn, warnings, verb: 'finish', summary, queuedPrs, config: cfg });
      if (held) return held;
      const workedBy = { ...(task.workedBy || {}) };
      if (!CLOSED_PHASES.includes(from)) workedBy[from] = agent;
      const update = { status: 'done', phase: 'done', doneBy: agent, doneAt: now, summary, updatedAt: now,
        claimedBy: null, claimedAt: null, claimedRole: null, workedBy, review: null, ...END_RUN,
        ...(task.askRun ? { askRun: FieldValue.delete() } : {}),
        ...(task.reviewQueue ? { reviewQueue: FieldValue.delete() } : {}),
        ...(task.reviewDropped ? { reviewDropped: FieldValue.delete() } : {}),
        ...(task.reviewNotice ? { reviewNotice: FieldValue.delete() } : {}),
        ...(task.reviewRetry ? { reviewRetry: FieldValue.delete() } : {}),
        ...(task.pendingReviewPost ? { pendingReviewPost: FieldValue.delete() } : {}) };
      const metrics = recordTaskMetrics(task, { phase: 'done' }, { config: cfg, now });
      if (metrics) update.metrics = metrics;
      tx.update(ref, update);
      this.logEvent(ref, { agent, role: task.claimedRole || PHASE_ROLES[from], action: 'done', from, to: 'done', note: summary }, tx);
      const { askRun: _a, reviewQueue: _rq, reviewDropped: _rd, reviewNotice: _rn, reviewRetry: _rr, pendingReviewPost: _pr, ...plain } = update;
      const baseTask = { ...task };
      for (const k of ['askRun', 'reviewQueue', 'reviewDropped', 'reviewNotice', 'reviewRetry', 'pendingReviewPost']) delete baseTask[k];
      return { ...baseTask, ...plain, from, warnings };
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
      const update = { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null, updatedAt: now, ...END_RUN };
      tx.update(ref, update);
      this.logEvent(ref, { agent, role: task.claimedRole || null, action: 'released', note: '' }, tx);
      return { ...task, ...update, releasedBy: agent };
    });
  }

  // ---------- handoffs ----------

  /**
   * Records where `agent` left off. Any tasks it still has claimed in the project
   * (or the one given) go back to the queue, carrying the handoff so the next agent continues them first.
   */
  /** mayRefuse false (the automatic handoff when an AI hits its limit) redacts and strips instead of refusing. */
  async handoff({ agent, project, summary, next = '', taskId = null, files = [], localPaths = undefined, mayRefuse = true }) {
    agent = normalizeName(agent, 'agent name');
    project = normalizeName(project, 'project');
    summary = String(summary || '').trim();
    if (!summary) throw new HubError('A handoff needs a summary: --summary "what you did".');
    const guarded = this.guardText([
      { key: 'summary', where: 'The handoff summary', text: summary },
      { key: 'next', where: 'The next step', text: String(next || '') },
      ...files.filter(Boolean).map((f, i) => ({ key: `file${i}`, where: 'A file name', text: f })),
    ], { mayRefuse });
    ({ summary, next } = guarded.values);
    files = files.filter(Boolean).map((_, i) => guarded.values[`file${i}`]);
    // Handoffs only ever warn (they record what happened).
    const localPathWarnings = checkLocalPaths([{ where: 'The next step', text: next, mode: 'prose' }], localPaths ?? localPathSettings(readConfig()), { mayRefuse: false });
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
        const update = { lastHandoff: entry, updatedAt: now, ...END_RUN };
        if (t.status === 'claimed') Object.assign(update, { status: 'todo', claimedBy: null, claimedAt: null, claimedRole: null });
        tx.update(doc.ref, update);
        this.logEvent(doc.ref, { agent, role: t.claimedRole || PHASE_ROLES[phaseOf(t)], action: 'handoff', note: [summary, next && `next: ${next}`].filter(Boolean).join(' / ') }, tx);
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
    return { id: handoffRef.id, ...entry, project, released, ...(localPathWarnings.length ? { localPathWarnings } : {}), ...(guarded.notes.length ? { guardNotes: guarded.notes } : {}) };
  }

  async handoffHistory({ project, limit = 10 }) {
    const snap = await this.col('handoffs').orderBy('createdAt', 'desc').limit(project ? 300 : limit).get();
    let list = snap.docs.map(fromDoc);
    if (project) list = list.filter((h) => h.project === project);
    return list.slice(0, limit).map((h) => ({ ...h, at: toDate(h.at) }));
  }

  async getProject(project) {
    const live = this.liveDocs('projects');
    if (live) {
      const doc = live.find((d) => d.id === project);
      return doc ? fromDoc(doc) : null;
    }
    const snap = await this.col('projects').doc(project).get();
    return snap.exists ? fromDoc(snap) : null;
  }

  async touchProject(project) {
    await this.col('projects').doc(project).set({ name: project, updatedAt: this.now() }, { merge: true });
  }

  // ---------- notes ----------

  async addNote({ title, body = '', tags = [], source = '', project = null, agent = null, type = 'note', taskIds = [],
    confidence = null, evidence = null, method = null, status = null, severity = null, replaces = null, key = null, loop = null }) {
    title = String(title || '').trim();
    if (!title) throw new HubError('A note needs a title, e.g. hub note "Competitor pricing" --body "...".');
    const guarded = this.guardText([
      { key: 'title', where: 'The title', text: title },
      { key: 'body', where: 'The body', text: String(body || '') },
      { key: 'source', where: 'The source', text: String(source || '') },
      { key: 'evidence', where: 'The evidence', text: evidence },
    ]);
    ({ title, body, source, evidence } = guarded.values);
    type = String(type || 'note').toLowerCase();
    if (!NOTE_TYPES.includes(type)) throw new HubError(`Unknown note type "${type}". Types: ${NOTE_TYPES.join(', ')}.`);
    tags = tags.map((t) => normalizeName(t, 'tag'));
    const now = this.now();
    const statuses = NOTE_STATUSES[type];
    if (status && !statuses) throw new HubError(`Only ${Object.keys(NOTE_STATUSES).join(', ')} entries have a status.`);
    if (severity && type !== 'finding') throw new HubError('Only findings have a severity (--type finding).');
    let old = null;
    if (replaces) {
      if (type !== 'decision') throw new HubError('--replaces is for decisions: the new decision amends an earlier one.');
      old = await this.getNote(replaces);
      if ((old.type || 'note') !== 'decision') throw new HubError(`${old.id} isn't a decision.`);
    }
    const extra = {
      confidence: checkChoice(confidence, CONFIDENCE, 'confidence'),
      evidence: [evidenceEntry(evidence, method, agent, now)].filter(Boolean),
      ...(statuses ? { status: checkChoice(status, statuses, `${type} status`) || statuses[0] } : {}),
      ...(type === 'finding' ? { severity: checkChoice(severity, SEVERITIES, 'severity') || 'medium' } : {}),
      ...(old ? { replaces: old.id } : {}),
      ...(key ? { key: String(key) } : {}),
      ...(loop ? { loop } : {}),
    };
    if (extra.evidence.length && !extra.confidence) extra.confidence = 'confirmed';
    const data = {
      title,
      body: String(body || ''),
      type,
      tags,
      source: String(source || ''),
      project,
      agent,
      taskIds: taskIds.filter(Boolean).map((t) => String(t).trim().toUpperCase()),
      createdAt: now,
      updatedAt: now,
      version: 1,
      ...extra,
      keywords: tokenize(`${title} ${body} ${tags.join(' ')} ${type}`).slice(0, 300),
    };
    const id = await this.createWithShortId('notes', 'n', data);
    if (old) await this.editNote({ id: old.id, status: 'amended', supersededBy: id, agent: agent || 'user' });
    for (const t of data.taskIds) {
      const ref = this.col('tasks').doc(t);
      if (!(await ref.get()).exists) continue;
      await this.logEvent(ref, { agent: agent || 'user', role: null, action: 'note', note: `knowledge: ${id} ${title}` });
      // An open question on a task is for the user: the task waits until every one is answered.
      if (type === 'question' && data.status === 'open') await ref.update({ waitingOn: FieldValue.arrayUnion(id), updatedAt: now });
    }
    return { id, ...data, ...(guarded.notes.length ? { guardNotes: guarded.notes } : {}) };
  }

  /** A question was answered: its tasks stop waiting on it, and a loop question acts on the answer. */
  async questionAnswered(note, agent, now = this.now()) {
    const answer = String(note.answer || '').trim().toLowerCase();
    for (const t of note.taskIds || []) {
      const ref = this.col('tasks').doc(t);
      const snap = await ref.get();
      if (!snap.exists) continue;
      const update = { waitingOn: FieldValue.arrayRemove(note.id), updatedAt: now };
      if (note.loop?.task === t && /^keep going/.test(answer)) update[`failCount.${note.loop.phase}`] = FieldValue.delete();
      await ref.update(update);
      if (note.loop?.task === t && /^drop it/.test(answer) && !['done', 'cancelled'].includes(phaseOf(fromDoc(snap)))) {
        await this.setPhase({ taskId: t, phase: 'cancelled', agent, role: 'person', note: `the user said: ${note.answer}` });
      } else if (note.loop?.task === t && !/^keep going/.test(answer)) {
        await this.logEvent(ref, { agent, role: 'person', action: 'note', note: `the user said what to change: ${note.answer}` });
      }
    }
  }

  /**
   * Changes a note; the previous version is kept in its history. Also sets confidence,
   * status (decision/finding/question), severity, adds evidence, or answers a question.
   */
  async editNote({ id, title, body, tags, type, agent = 'user', confidence, status, severity, evidence, method, answer, settledBy, supersededBy }) {
    ({ title, body, evidence, answer } = this.guardText([
      { key: 'title', where: 'The title', text: title },
      { key: 'body', where: 'The body', text: body },
      { key: 'evidence', where: 'The evidence', text: evidence },
      { key: 'answer', where: 'The answer', text: answer },
    ]).values);
    const ref = this.col('notes').doc(String(id).trim());
    const now = this.now();
    if (settledBy) await this.getNote(settledBy); // must exist
    const edited = await this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HubError(`There's no note "${id}".`);
      const n = fromDoc(snap);
      const next = {
        title: title != null ? String(title).trim() || n.title : n.title,
        body: body != null ? String(body) : n.body,
        tags: tags != null ? tags.map((t) => normalizeName(t, 'tag')) : n.tags || [],
        type: type != null ? String(type).toLowerCase() : n.type || 'note',
      };
      if (!NOTE_TYPES.includes(next.type)) throw new HubError(`Unknown note type "${next.type}". Types: ${NOTE_TYPES.join(', ')}.`);
      const statuses = NOTE_STATUSES[next.type];
      if (confidence != null) next.confidence = checkChoice(confidence, CONFIDENCE, 'confidence');
      if (answer != null || settledBy) {
        if (next.type !== 'question') throw new HubError(`${n.id} isn't a question (--type question).`);
        Object.assign(next, { status: 'answered', answer: String(answer || n.answer || ''), settledBy: settledBy || n.settledBy || null, answeredBy: agent, answeredAt: now });
      }
      if (status != null) {
        if (!statuses) throw new HubError(`${n.type || 'note'} entries don't have a status (only ${Object.keys(NOTE_STATUSES).join(', ')}).`);
        next.status = checkChoice(status, statuses, `${next.type} status`);
      } else if (statuses && !n.status && !next.status) next.status = statuses[0];
      if (severity != null) {
        if (next.type !== 'finding') throw new HubError('Only findings have a severity.');
        next.severity = checkChoice(severity, SEVERITIES, 'severity');
      }
      if (supersededBy) next.supersededBy = supersededBy;
      const ev = evidenceEntry(evidence, method, agent, now);
      if (ev) {
        next.evidence = [...(n.evidence || []), ev];
        if (confidence == null && (!n.confidence || n.confidence !== 'confirmed')) next.confidence = 'confirmed';
      }
      const keep = ['title', 'body', 'tags', 'type', 'confidence', 'status', 'severity', 'answer', 'settledBy'];
      tx.create(ref.collection('versions').doc(), {
        ...Object.fromEntries(keep.filter((k) => n[k] !== undefined).map((k) => [k, n[k]])),
        tags: n.tags || [], type: n.type || 'note',
        version: n.version || 1, editedAt: n.updatedAt || n.createdAt, agent: n.updatedBy || n.agent || null,
      });
      const update = {
        ...next, updatedAt: now, updatedBy: agent, version: (n.version || 1) + 1,
        keywords: tokenize(`${next.title} ${next.body} ${next.tags.join(' ')} ${next.type} ${next.answer || ''}`).slice(0, 300),
      };
      tx.update(ref, update);
      return { ...n, ...update, wasOpen: n.status !== 'answered' };
    });
    // Answered (by note answer or note edit --status answered): its tasks stop waiting on it.
    if (edited.type === 'question' && edited.status === 'answered' && edited.wasOpen) await this.questionAnswered(edited, agent, now);
    const { wasOpen: _o, ...result } = edited;
    return result;
  }

  /**
   * Adds a note identified by a stable key, or brings the existing one up to date (keeping the
   * old version). Returns { note, result: 'added' | 'updated' | 'unchanged' }.
   */
  async upsertNote({ key, severity = null, taskIds = [], title, body = '', tags = [], type = 'reference', project = null, agent = 'agent-hub', confidence = null, evidence = null, method = null }) {
    const snap = await this.col('notes').where('key', '==', String(key)).limit(1).get();
    if (snap.empty) {
      const note = await this.addNote({ key, severity, taskIds, title, body, tags, type, project, agent, confidence, evidence, method });
      return { note, result: 'added' };
    }
    const n = fromDoc(snap.docs[0]);
    const same = n.title === title && n.body === body && (n.type || 'note') === type && JSON.stringify(n.tags || []) === JSON.stringify(tags.map((t) => normalizeName(t, 'tag')));
    if (same) return { note: n, result: 'unchanged' };
    const note = await this.editNote({ id: n.id, title, body, tags, type, agent });
    return { note, result: 'updated' };
  }

  /** Each AI tool's plan and account (kept in the database only). */
  async agentAccounts() {
    const snap = await this.col('meta').doc('accounts').get();
    return (snap.exists && snap.data().agents) || {};
  }

  /** The order to fall back through when an AI runs out of usage, e.g. ['claude', 'grok-bot']. */
  async agentOrder() {
    const live = this.liveDocs('accounts');
    const snap = live ? live[0] : await this.col('meta').doc('accounts').get();
    return (snap?.exists && snap.data().order) || [];
  }

  async setAgentOrder(order) {
    const list = order.map((a) => normalizeName(a, 'agent name'));
    await this.col('meta').doc('accounts').set({ order: list, updatedAt: this.now() }, { merge: true });
    return list;
  }

  /** Names of the agents marked out of usage right now. */
  async outAgents(now = this.now()) {
    const docs = this.liveDocs('agents')?.filter((d) => d.data().status === 'out')
      || (await this.col('agents').where('status', '==', 'out').get()).docs;
    return new Set(docs.map(fromDoc).filter((a) => !a.until || toDate(a.until) > now).map((a) => a.name));
  }

  /**
   * The allowances of an AI's plan the hub saw used up and that haven't reset yet:
   * Map of AI -> { <allowance id>: Date }, such as antigravity -> { gemini: <reset> }.
   */
  async allowancesOut(now = this.now()) {
    const docs = this.liveDocs('agents') || (await this.col('agents').get()).docs;
    const out = new Map();
    for (const a of docs.map(fromDoc)) {
      const held = Object.entries(a.allowanceOut || {}).map(([id, at]) => [id, toDate(at)]).filter(([, at]) => at && at > now);
      if (held.length) out.set(a.name, Object.fromEntries(held));
    }
    return out;
  }

  /** The first agent in the fallback order after `agent` that isn't out of usage. */
  async nextAgent(agent) {
    const [order, out] = await Promise.all([this.agentOrder(), this.outAgents()]);
    const i = order.indexOf(agent);
    return [...order.slice(i + 1), ...order.slice(0, Math.max(i, 0))].find((a) => a !== agent && !out.has(a)) || null;
  }

  /** Saves plans ({ claude: 'Pro' }) and/or one account for the given (or all) agents. */
  async setAgentAccounts({ plans = {}, account = null, agents = [] }) {
    // Only the given agents' fields change; the fallback order (same document) and the rest stay.
    const ref = this.col('meta').doc('accounts');
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const cur = { ...((snap.exists && snap.data().agents) || {}) };
      const names = new Set([...Object.keys(plans), ...(account ? agents : [])]);
      for (const a of names) {
        const n = normalizeName(a, 'agent name');
        cur[n] = { ...(cur[n] || {}), ...(plans[a] ? { plan: String(plans[a]).trim() } : {}), ...(account ? { account: String(account).trim() } : {}) };
      }
      tx.set(ref, { agents: cur, updatedAt: this.now() }, { merge: true });
      return cur;
    });
  }

  async noteVersions(id) {
    const snap = await this.col('notes').doc(String(id).trim()).collection('versions').orderBy('version', 'asc').get();
    return snap.docs.map(fromDoc);
  }

  /** Knowledge-base entries, newest first; optionally one type and/or one project (plus global ones). */
  async listNotes({ project, type, status, limit = 20 } = {}) {
    let snap;
    if (type) snap = await this.col('notes').where('type', '==', String(type).toLowerCase()).get();
    else snap = await this.col('notes').orderBy('createdAt', 'desc').limit(project ? 500 : limit).get();
    let list = snap.docs.map(fromDoc);
    if (project) list = list.filter((n) => n.project === project || !n.project);
    if (status) list = list.filter((n) => n.status === String(status).toLowerCase());
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list.slice(0, limit);
  }

  /** What every AI should know about a project: its key decisions and known gotchas (plus global ones). */
  async memory(project) {
    const snap = await this.col('notes').where('type', 'in', ['decision', 'gotcha', 'finding', 'question']).get();
    const list = snap.docs.map(fromDoc).filter((n) => n.project === project || !n.project);
    list.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    const sev = { high: 0, medium: 1, low: 2 };
    return {
      // only decisions still in force (amended, reversed and expired ones are history)
      decisions: list.filter((n) => n.type === 'decision' && (!n.status || n.status === 'active')).slice(0, 8),
      gotchas: list.filter((n) => n.type === 'gotcha').slice(0, 5),
      findings: list.filter((n) => n.type === 'finding' && (n.status || 'open') === 'open' && n.severity !== 'low')
        .sort((a, b) => sev[a.severity || 'medium'] - sev[b.severity || 'medium']).slice(0, 5),
      questions: list.filter((n) => n.type === 'question' && (n.status || 'open') === 'open').slice(0, 5),
    };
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
    ({ note } = this.guardText([{ key: 'note', where: 'The note', text: String(note || '') }]).values);
    const ref = this.col('agents').doc(agent);
    const now = this.now();
    // GH-52: when it ran out, so hub status and hub agents can say since when.
    const cur = (await ref.get()).data();
    const outSince = cur?.status === 'out' && cur.outSince && (!cur.until || toDate(cur.until) > now) ? cur.outSince : now;
    const data = { name: agent, status: 'out', until, note: String(note || ''), outSince, updatedAt: now };
    await ref.set(data, { merge: true });
    return data;
  }

  async setBack({ agent }) {
    agent = normalizeName(agent, 'agent name');
    const data = { name: agent, status: 'available', until: null, note: '', outSince: null, updatedAt: this.now() };
    await this.col('agents').doc(agent).set({ ...data, allowanceOut: FieldValue.delete() }, { merge: true });
    return data;
  }

  /** Called when an agent starts: it evidently has usage, so mark it available. */
  async touchAgent(agent) {
    agent = normalizeName(agent, 'agent name');
    const now = this.now();
    await this.col('agents').doc(agent).set(
      { name: agent, status: 'available', until: null, note: '', outSince: null, lastSeen: now, updatedAt: now },
      { merge: true }
    );
  }

  async agents() {
    const now = this.now();
    const docs = this.liveDocs('agents') || (await this.col('agents').get()).docs;
    return docs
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
    const [overview, memory] = await Promise.all([this.status(project), this.memory(project)]);
    return { agent, task, ...overview, memory };
  }
}
