import { HubError } from './errors.js';
import { DEFAULT_STEP_TEXT, formatSteps, safeWorkflowSettings, stepLabel } from './task-workflows.js';
import { formatRoles, rolesSettings } from './roles.js';
import { EFFORTS, formatModel, modelsSettings } from './models.js';

/**
 * GH-353: the monthly workflow review (step 5 of Casey's workflow design, 2026-12-10). Off by default.
 *
 * Once a month the hub builds a report of how each workflow did in the month before (tasks finished
 * and cancelled, reviews sent back, moves back, steps skipped, moves up to a bigger workflow, time
 * taken, and each AI's turns as a rough measure of usage), from task history alone: building it uses
 * no AI. With reports.monthlyReview set to a project, the hub files one research task there with the
 * report, and one AI reads it and records suggested changes to workflows, roles or models as
 * questions for the person. It never changes a setting itself: the hub refuses shared-setting
 * changes from AIs while that job runs (src/cli.js, reportJobRefusal).
 */

export const MONTHLY_REVIEW_OFF = 'off';
export const DEFAULT_MONTHLY_REVIEW = MONTHLY_REVIEW_OFF;
/** Most suggestions the AI may make in one review, so one job stays small. */
export const MAX_SUGGESTIONS = 5;
const PROJECT_RE = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const AIS = Object.freeze(Object.keys(EFFORTS));
/** Events that end a piece of an AI's work: a step finished, a review, a handoff. */
const TURN_ACTIONS = new Set(['phase', 'review', 'done', 'handoff']);
const ORDER = ['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy', 'done'];

/** reports.monthlyReview: "off", or the project to file the review task in. */
export function parseMonthlyReview(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  if (v === MONTHLY_REVIEW_OFF || v === 'false' || v === 'none') return MONTHLY_REVIEW_OFF;
  if (!PROJECT_RE.test(v)) {
    throw new HubError(`reports.monthlyReview must be "off" or the name of the project to file the review task in (letters, digits, "." and "-"); got ${JSON.stringify(raw)}.`);
  }
  return v;
}

/** The project the monthly review is filed in, or null when it is off (or the setting is bad). */
export function monthlyReviewProject(config) {
  const raw = config?.reports?.monthlyReview;
  if (raw === undefined || raw === null) return null;
  try {
    const v = parseMonthlyReview(raw);
    return v === MONTHLY_REVIEW_OFF ? null : v;
  } catch {
    return null;
  }
}

/** "YYYY-MM" checked, or a refusal that says the format. */
export function parseMonth(raw) {
  const v = String(raw ?? '').trim();
  if (!MONTH_RE.test(v)) throw new HubError(`Give the month as YYYY-MM, e.g. 2026-11 (got ${JSON.stringify(raw)}).`);
  return v;
}

/** The month before `now`'s month, as "YYYY-MM". Months are UTC. */
export function previousMonth(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return d.toISOString().slice(0, 7);
}

/** { from, to }: the first moment of the month and of the next one (UTC). */
export function monthBounds(month) {
  const [, y, m] = MONTH_RE.exec(parseMonth(month));
  return { from: new Date(Date.UTC(Number(y), Number(m) - 1, 1)), to: new Date(Date.UTC(Number(y), Number(m), 1)) };
}

export function monthName(month) {
  const { from } = monthBounds(month);
  return from.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

const toMs = (v) => {
  if (!v) return null;
  const d = v instanceof Date ? v : typeof v.toDate === 'function' ? v.toDate() : new Date(v);
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
};

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const round1 = (n) => (n === null ? null : Math.round(n * 10) / 10);
const bump = (obj, key, by = 1) => { obj[key] = (obj[key] || 0) + by; };

function emptyRow() {
  return { finished: 0, cancelled: 0, reviews: 0, sentBack: 0, movedBack: 0, movedUp: 0, madeLighter: 0, ciFailures: 0, skipped: {}, turns: {}, hours: [] };
}

/**
 * The report for `month`, from the tasks closed in it (done or cancelled, by doneAt) and each one's
 * history (`eventsById`: task id -> events, oldest first). Pure: no database, no AI.
 * Per workflow (a task with none counts as "none"): tasks finished and cancelled; reviews and how
 * many sent the work back (changes or fail); moves back to an earlier step; moves up to a bigger
 * workflow, and changes to a lighter one (triage may pick one); CI failures (when pilot metrics
 * recorded them); skipped steps; each AI's turns (a step finished, a review, or a handoff: a rough
 * measure of usage); and the median hours from created to finished.
 */
export function workflowReport(tasks, eventsById = {}, { month } = {}) {
  const { from, to } = monthBounds(month);
  const rows = {};
  for (const task of tasks || []) {
    const doneMs = toMs(task.doneAt);
    if (doneMs === null || doneMs < from.getTime() || doneMs >= to.getTime()) continue;
    const name = task.workflow || 'none';
    const row = (rows[name] ||= emptyRow());
    const cancelled = task.phase === 'cancelled';
    if (cancelled) row.cancelled += 1;
    else {
      row.finished += 1;
      const createdMs = toMs(task.createdAt);
      if (createdMs !== null && doneMs >= createdMs) row.hours.push((doneMs - createdMs) / 3600e3);
    }
    if (Number.isInteger(task.metrics?.ciFailures)) row.ciFailures += task.metrics.ciFailures;
    for (const e of eventsById[task.id] || []) {
      if (e.action === 'review') {
        row.reviews += 1;
        if (e.verdict === 'changes' || e.verdict === 'fail') row.sentBack += 1;
      }
      if (e.action === 'phase' && e.to !== 'cancelled' && ORDER.indexOf(e.to) >= 0 && ORDER.indexOf(e.from) > ORDER.indexOf(e.to)) row.movedBack += 1;
      // A later choice of workflow records how it changed the steps (GH-353); the one written when
      // the task was created, and older ones, don't, so they count as neither.
      if (e.action === 'workflow' && e.change === 'up') row.movedUp += 1;
      if (e.action === 'workflow' && e.change === 'down') row.madeLighter += 1;
      if (e.action === 'skip' && e.from) bump(row.skipped, stepLabel(e.from));
      if (TURN_ACTIONS.has(e.action) && AIS.includes(e.agent)) bump(row.turns, e.agent);
    }
  }
  const workflows = {};
  const totals = { ...emptyRow(), hours: [] };
  for (const [name, row] of Object.entries(rows).sort(([a], [b]) => a.localeCompare(b))) {
    const { hours, ...rest } = row;
    workflows[name] = { ...rest, medianHours: round1(median(hours)) };
    for (const k of ['finished', 'cancelled', 'reviews', 'sentBack', 'movedBack', 'movedUp', 'madeLighter', 'ciFailures']) totals[k] += row[k];
    for (const [k, n] of Object.entries(row.skipped)) bump(totals.skipped, k, n);
    for (const [k, n] of Object.entries(row.turns)) bump(totals.turns, k, n);
    totals.hours.push(...hours);
  }
  const { hours, ...totalRest } = totals;
  return { month, from: from.toISOString(), to: to.toISOString(), workflows, totals: { ...totalRest, closed: totalRest.finished + totalRest.cancelled, medianHours: round1(median(hours)) } };
}

const listOf = (obj) => {
  const parts = Object.entries(obj).sort(([, a], [, b]) => b - a).map(([k, n]) => `${k} ${n}`);
  return parts.length ? parts.join(', ') : 'none';
};

function rowLines(row) {
  return [
    `  finished ${row.finished}, cancelled ${row.cancelled}${row.medianHours !== null ? `, median ${row.medianHours} hours from created to finished` : ''}`,
    `  reviews ${row.reviews}, sent back ${row.sentBack} (changes or fail); moved back to an earlier step ${row.movedBack} times; moved up to a bigger workflow ${row.movedUp} times; changed to a lighter one ${row.madeLighter} times${row.ciFailures ? `; CI failures ${row.ciFailures}` : ''}`,
    `  steps skipped: ${listOf(row.skipped)}`,
    `  AI turns (a step finished, a review or a handoff; a rough measure of usage): ${listOf(row.turns)}`,
  ];
}

export function formatWorkflowReport(report) {
  const names = Object.keys(report.workflows);
  if (!names.length) return `Workflow report for ${monthName(report.month)} (UTC): no tasks were finished or cancelled.`;
  return [
    `Workflow report for ${monthName(report.month)} (UTC): ${report.totals.closed} tasks closed.`,
    ...names.flatMap((n) => [`${n}:`, ...rowLines(report.workflows[n])]),
    'All workflows:',
    ...rowLines(report.totals),
  ].join('\n');
}

/** The settings the review may suggest changing, as they are now, so the job needs no other command. */
export function settingsSnapshot(config) {
  const w = safeWorkflowSettings(config);
  const roles = rolesSettings(config);
  const models = modelsSettings(config);
  return [
    `Workflows (default ${w.default}; always full for: ${w.forced.join(', ') || 'nothing'}):`,
    ...Object.entries(w.list).map(([n, d]) => `  ${n}: ${formatSteps(d.steps)}`),
    `Roles (roles.primary; when the first choice is busy: ${roles.whenBusy}): ${formatRoles(roles.primary)}`,
    `Models (models.perAi; when the first choice is out of usage: ${models.whenLimited}):`,
    ...AIS.map((a) => `  ${formatModel(a, config)}`),
  ].join('\n');
}

/** The review task's details: the report, the settings as they are, and what to do. */
export function reviewTaskDetails(report, config) {
  return [
    `Monthly workflow review for ${monthName(report.month)}, filed by the hub because reports.monthlyReview is on. Building this report used no AI; reading it is one research job.`,
    '',
    formatWorkflowReport(report),
    '',
    'Settings now:',
    settingsSnapshot(config),
    '',
    `Steps: ${Object.keys(DEFAULT_STEP_TEXT).map(stepLabel).join(', ')}.`,
  ].join('\n');
}

/** The prompt for the review job (src/delegate.js promptFor). No files, no commits, no settings. */
export function reviewPromptLines(task, agent) {
  return [
    `You are ${agent}, working through Agent Hub (the shared task list for the user's AI tools). Your task is ${task.id}: the monthly workflow review. It is research: you read a report and suggest changes; you change nothing.`,
    `1. Claim it: hub claim ${task.id} --agent ${agent}   (or hub_claim).`,
    '2. Read the report and the settings in the task data. Look for patterns worth acting on: a workflow whose work is often sent back or moved back (it may need a step it skips, or a bigger workflow), steps that are skipped almost every time (the workflow may not need them), work moved up to a bigger workflow often, an AI with far more turns than the others (its plan runs out first), slow workflows.',
    `3. For each change worth making, at most ${MAX_SUGGESTIONS}, record one question for the person: hub note "<the suggested change, the numbers that show why, and the command the person would run, such as hub workflow set ..., hub role set ... or hub model set ...>" --type question --task ${task.id}   (or hub_note). A month with few tasks proves little: say so rather than suggest a change on thin evidence. If nothing is worth changing, record no question.`,
    '4. Never change a setting yourself, not even one the report clearly supports: the person decides. The hub refuses setting changes from AIs while this job runs. Don\'t edit files, commit, push or open a pull request.',
    `5. Finish: hub done ${task.id} --agent ${agent} --summary "how many changes you suggested, in a few words each, or that none are needed"   (or hub_done).`,
  ];
}

/** The report for `month`, read from the hub database. Uses no AI. */
export async function buildWorkflowReport(hub, { month, project = null }) {
  const { from, to } = monthBounds(month);
  const tasks = await hub.closedTasksBetween({ from, to, project });
  const eventsById = {};
  for (const t of tasks) eventsById[t.id] = await hub.taskEvents(t.id);
  return workflowReport(tasks, eventsById, { month });
}

/** Months this process has already seen filed, so a running daemon reads the database once a month. */
const filedHere = new Set();
/** Notes already given by this process, so a daemon says each one once rather than every pass. */
const notedHere = new Set();
export function forgetFiledReportsForTests() {
  filedHere.clear();
  notedHere.clear();
}
function noteOnce(month, note) {
  if (notedHere.has(note)) return null;
  notedHere.add(note);
  return { month, note };
}

/**
 * Files last month's review task, once for every computer, when reports.monthlyReview names a
 * project. Called on each daemon pass. Returns null when there is nothing to do, else
 * { month, task } (the task filed) or { month, note } (why none was filed).
 */
export async function fileMonthlyReview(hub, { now = new Date(), config } = {}) {
  const project = monthlyReviewProject(config);
  if (!project) return null;
  const month = previousMonth(now);
  const key = `workflows-${month}`;
  if (filedHere.has(key)) return null;
  if (await hub.getReport(key)) {
    filedHere.add(key);
    return null;
  }
  if (!(await hub.getProject(project))) {
    return noteOnce(month, `reports.monthlyReview names the project "${project}", which the hub doesn't have, so no monthly workflow review was filed. Fix it: hub config set reports.monthlyReview <project>`);
  }
  const research = safeWorkflowSettings(config).list.research;
  if (!research || !research.steps.includes('planning')) {
    return noteOnce(month, 'The monthly workflow review is a research task and needs the "research" workflow with a plan step (workflows.list), which isn\'t there, so none was filed. Put it back: hub workflow set research triage,plan');
  }
  const report = await buildWorkflowReport(hub, { month });
  if (!(await hub.claimReport(key, { kind: 'workflows', month, project }))) {
    filedHere.add(key);
    return null;
  }
  filedHere.add(key);
  if (!report.totals.closed) {
    await hub.updateReport(key, { skipped: 'no tasks closed' });
    return { month, note: `No tasks were closed in ${monthName(month)}, so no monthly workflow review was needed.` };
  }
  let task;
  try {
    task = await hub.addTask({
      title: `Monthly workflow review: ${monthName(month)}`,
      details: reviewTaskDetails(report, config),
      project,
      priority: 3,
      agent: 'hub',
      role: 'creator',
      kind: 'research',
      workflow: 'research',
      skip: research.steps.includes('triage') ? ['triage'] : [],
      skipWhy: 'filed by the hub with the report; nothing to sort',
      phase: 'planning',
      report: key,
      config,
    });
  } catch (e) {
    // The task wasn't filed, so give the month back for the next pass to try again.
    filedHere.delete(key);
    await hub.dropReport(key).catch(() => {});
    throw e;
  }
  // Once the task exists the claim stays, whatever happens next, so a month is never filed twice
  // (Codex review of PR 381). Recording the task's ID on the claim is only for people reading it.
  try {
    await hub.updateReport(key, { task: task.id });
  } catch (e) {
    return { month, task: task.id, note: `Filed ${task.id}, but couldn't record it on reports/${key} (${e.message}); it won't be filed again.` };
  }
  return { month, task: task.id };
}
