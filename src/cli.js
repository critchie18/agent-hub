import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { JOB_KINDS, agentKindsSettings, kindRefusal, taskKind, taskKindRefusal } from './agent-kinds.js';
import { Hub, PHASES, PHASE_ROLES, NOTE_TYPES, NOTE_STATUSES, CONFIDENCE, phaseOf, normalizeName, approvalReason, needsApproval, needsDeployApproval, reviewWork, reviewBreakerReason, taskStopReason, gatesEnabled } from './store.js';
import { collect, render, writeExport, isGitRepo, gitPull, gitCommitPush } from './export.js';
import { HubError } from './errors.js';
import { parseUntil, relTime, toDate } from './time.js';
import { resolveProject, gitTop } from './project.js';
import { JOB_COMMANDS } from './broker.js';
import { hasLinkedWorktrees, readOriginUrl, safeGitStatus } from './gitread.js';
import { DEFAULT_MAX_JOBS, dispatch, explainQueue, runSettings } from './dispatch.js';
import { dispatchLock } from './supervisor-launch.js';
import { routingUsage, usageBlock, usesUsage } from './routing.js';
import { formatUsageWindows, USAGE_WINDOWS_LABEL } from './usage-windows.js';
import { DEFAULT_INTERVAL, SCHEDULER_INSTRUCTIONS, formatHeartbeat, readDaemon, readHeartbeat, runDaemon, startDaemon, stopDaemon, tick } from './daemon.js';
import { protocolText, setupProject, KNOWN_AGENTS } from './protocol.js';
import { defaultKeyPath, hubDir, writeConfig, readConfig, reviewLimits } from './config.js';
import { readKey, checkGoogleLogin, connectionPlan } from './db.js';
import { setupAgents, registerMcp, finishCodexMcp } from './agents.js';
import { runDoctor, formatDoctor, appApprovalChecks, taskMentionCheck } from './doctor.js';
import { localPathChecks, localPathReport, localPathSettings } from './local-paths.js';
import { formatParallelCaps, getConfigSetting, listConfigSettings, PARALLEL_CAPS_LABEL, parallelCapSettings,
  requireInteractivePerson, setConfigSetting, unsetConfigSetting, isInteractivePerson, isSharedSetting, checkSharedSetting,
  settingsHelp, formatSettingsHelp } from './settings.js';
import { ciCheckPoint, ciSummary, formatSteps, effectiveSteps, safeWorkflowSettings, stepLabel, stepText, validateSteps } from './task-workflows.js';
import { jobsDir, jobDoctorChecks, jobSettings, jobSnapshot, jobStatusLines, inSandbox, insideHubJob, personSettings, runAsSetting, brokerSocketSetting, runAsBlock, JOB_WRAPPER } from './jobs.js';
import { TOPICS, topicList } from './guides.js';
import { renderHelp } from './commands.js';
import { hubVersion, ROOT } from './version.js';
import { toolList, loadCatalog, readUser, setOn, setOff, addTool, removeTool, installerCommand, osKey } from './tools.js';
import { which, launch } from './doctor.js';
import { execFileSync } from 'node:child_process';
import { GitHub, parseRepo } from './github.js';
import { restrictedGitHubMode, strictestGitHubMode } from './github-mode.js';
import { serveMcp } from './mcp.js';
import { RUNNERS, localRunnerAvailability, startJob } from './delegate.js';
import { RUNNER_ORDER, isUnattendedAllowed } from './signin-guard.js';
import { ROLE_STEPS, parseRoleSteps, roleStep, rolesSettings } from './roles.js';
import { ALLOWANCES, EFFORTS, formatModel, modelsSettings } from './models.js';
import { buildWorkflowReport, formatWorkflowReport, parseMonth, previousMonth } from './reports.js';
import { formatSignInStatus, serverAiUser, serverSignInChecks, signInAgents, signInStatus } from './signin-status.js';
import { AGENT_PROFILES, PROFILE_TAGS, PROFILE_EVIDENCE, profileBody } from './agent-profiles.js';
import { labelRecalled } from './guard.js';
import { linkProject, unlinkProject, pushTasks, syncProject, planLink, markForGitHub, checkTaskCi } from './sync.js';
import { prLinks } from './workflow.js';
import { allowedPrRepos, postPendingReviewToPrs, reviewRunSettings, taskPrLinks } from './review-runs.js';
import { readAllUsage, formatUsage, usageJson, USAGE_AGENTS, readClaudeSnapshot, USAGE_TTL_MS } from './usage.js';
import { formatOutages, listOutages } from './outages.js';
import { DEFAULT_HOLD_MINUTES } from './usage-limit.js';

export const HELP = renderHelp();

export const OPTIONS = {
  project: { type: 'string', short: 'p' },
  agent: { type: 'string', short: 'a' },
  json: { type: 'boolean' },
  all: { type: 'boolean' },
  done: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  details: { type: 'string', short: 'd' },
  priority: { type: 'string' },
  kind: { type: 'string' },
  summary: { type: 'string', short: 's' },
  next: { type: 'string', short: 'n' },
  task: { type: 'string', short: 't' },
  files: { type: 'string' },
  body: { type: 'string', short: 'b' },
  tags: { type: 'string' },
  source: { type: 'string' },
  until: { type: 'string', short: 'u' },
  note: { type: 'string' },
  key: { type: 'string' },
  step: { type: 'string' },
  effort: { type: 'string' },
  'when-out': { type: 'boolean' },
  month: { type: 'string' },
  limit: { type: 'string' },
  winget: { type: 'string' },
  apt: { type: 'string' },
  dnf: { type: 'string' },
  npm: { type: 'string' },
  uv: { type: 'string' },
  'script-windows': { type: 'string' },
  'script-linux': { type: 'string' },
  command: { type: 'string' },
  description: { type: 'string' },
  off: { type: 'boolean' },
  phase: { type: 'string' },
  role: { type: 'string' },
  keep: { type: 'boolean' },
  type: { type: 'string' },
  global: { type: 'boolean' },
  title: { type: 'string' },
  'no-push': { type: 'boolean' },
  to: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'no-import': { type: 'boolean' },
  'no-github': { type: 'boolean' },
  verdict: { type: 'string' },
  then: { type: 'string' },
  confidence: { type: 'string' },
  evidence: { type: 'string' },
  method: { type: 'string' },
  status: { type: 'string' },
  severity: { type: 'string' },
  replaces: { type: 'string' },
  'settled-by': { type: 'string' },
  account: { type: 'string' },
  plan: { type: 'string', multiple: true },
  desktop: { type: 'boolean' },
  region: { type: 'string' },
  'no-run': { type: 'boolean' },
  interval: { type: 'string' },
  size: { type: 'string' },
  labels: { type: 'string' },
  'cloud-build': { type: 'boolean' },
  builder: { type: 'string' },
  'follow-up-of': { type: 'string' },
  user: { type: 'string' },
  workflow: { type: 'string' },
  skip: { type: 'string' },
  'skip-why': { type: 'string' },
  'goes-live': { type: 'boolean' },
  'no-goes-live': { type: 'boolean' },
  'asked-by': { type: 'string' },
};

const list = (s) =>
  String(s || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

function when(d) {
  return d ? d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
}

function indent(text, pad = '    ') {
  return String(text).split('\n').map((l) => pad + l).join('\n');
}

export function fmtTask(t, now) {
  let s = `${t.id}  [P${t.priority ?? 2}] [${phaseOf(t)}] ${t.title}`;
  if (t.status === 'claimed') {
    s += `  (${t.claimedBy}${t.claimedRole ? ` as ${t.claimedRole}` : ''}, claimed ${relTime(t.claimedAt, now)}`;
    s += t.stale || t.isStale ? '; looks abandoned, any agent may take it)' : ')';
  } else if (t.status === 'done') {
    s += `  (${t.phase === 'cancelled' ? 'cancelled' : 'done'} by ${t.doneBy} ${relTime(t.doneAt, now)})`;
  } else if (approvalReason(t)) {
    s += `  (waiting for approval: ${approvalReason(t)})`;
  } else if (needsDeployApproval(t)) {
    s += '  (ready to deploy, waiting for your OK)';
  } else if (t.reviewDropped) {
    s += `  (${t.reviewDropped.reason})`;
  } else if (t.pendingReviewPost) {
    s += `  (review verdict by ${t.pendingReviewPost.by} saved; waiting to post to pull request${t.pendingReviewPost.error ? `: ${t.pendingReviewPost.error}` : ''})`;
  } else if (t.assignee && t.status === 'todo') {
    s += `  (for ${t.assignee})`;
  } else if (t.ciHold) {
    s += `  (review passed; moves on to ${t.ciHold.next} once the automatic tests (CI) pass)`;
  } else if (t.review) {
    const extra = t.reviewNotice?.action === 'requeued'
      ? `; ${t.reviewNotice.reason}`
      : t.reviewRetry?.agent
        ? `; retrying with ${t.reviewRetry.agent}`
        : '';
    s += `  (waiting for a review of the ${t.review.phase} work by an AI other than ${t.review.author}${extra})`;
  } else if (phaseOf(t) === 'review' && (t.reviewNotice?.action === 'requeued' || t.reviewRetry?.agent)) {
    s += `  (${t.reviewNotice?.action === 'requeued' ? t.reviewNotice.reason : `retrying review with ${t.reviewRetry.agent}`})`;
  } else if (t.returnedTo) {
    s += `  (back with ${t.returnedTo}: review said ${t.lastReview?.verdict === 'fail' ? 'FAIL' : 'make changes'})`;
  } else if (t.lastHandoff) {
    s += `  (half done; ${t.lastHandoff.agent} handed it back ${relTime(t.lastHandoff.at, now)})`;
  }
  return s;
}

function fmtEvent(e, now) {
  const what = e.action === 'phase' ? `${e.from} -> ${e.to}` : e.action === 'created' ? `created (${e.to})`
    : e.action === 'review' ? `review of ${e.from}: ${String(e.verdict).toUpperCase()}` : e.action === 'review-requested' ? `asked for a review of ${e.from} (then ${e.to})` : e.action;
  return `  ${relTime(e.at, now).padEnd(10)} ${String(e.agent || '').padEnd(12)} ${String(e.role || '').padEnd(15)} ${what}${e.note ? `: ${e.note}` : ''}`;
}

/** GH-349: a task's workflow, its steps and skips, for hub task show and hub task workflow. */
function workflowLines(t) {
  const left = effectiveSteps(t) || [];
  const lines = [`Workflow: ${t.workflow} (${t.workflowBy || 'chosen'}): ${formatSteps(t.steps || [])}`,
    `  Steps for this task: ${left.map(stepLabel).join(' -> ') || 'none'}${t.goesLive === false ? '   (not going live: no runbook or deploy)' : ''}`];
  for (const s of t.skips || []) lines.push(`  Skipped: ${stepLabel(s.phase)} by ${s.by}${s.why ? `: ${s.why}` : ''}`);
  return lines;
}

async function showTask(h, id, now) {
  const t = await h.getTask(id);
  const reviewing = t.review || phaseOf(t) === 'review';
  const [events, breakers, sharedCfg] = await Promise.all([
    h.taskEvents(t.id),
    reviewing && h.reviewBreakers(),
    h.configWithShared ? h.configWithShared(readConfig()) : readConfig(),
  ]);
  const reviewBlocks = breakers ? [...breakers]
    .filter(([agent]) => agent !== reviewWork(t).author)
    .map(([agent, breaker]) => reviewBreakerReason(agent, breaker)) : [];
  const stopped = ['done', 'cancelled'].includes(phaseOf(t)) ? null : taskStopReason(t, reviewLimits(sharedCfg));
  const lines = [fmtTask({ ...t, stale: h.isStale(t, now) }, now), `Project: ${t.project}   Phase: ${phaseOf(t)}   Status: ${t.status}`];
  const metaBits = [
    t.size && `Size: ${t.size}`,
    t.builder && `Builder: ${t.builder}${t.builderVendor ? ` (${t.builderVendor})` : ''}`,
    (t.cloudBuild || t.route) && `Route: ${t.route || (typeof t.cloudBuild === 'string' ? `cloud-build (${t.cloudBuild})` : 'cloud-build')}`,
    t.labels?.length && `Labels: ${t.labels.join(', ')}`,
  ].filter(Boolean);
  if (metaBits.length) lines.push(metaBits.join('   '));
  if (t.workflow) lines.push(...workflowLines(t));
  const need = approvalReason(t);
  if (need && !['done', 'cancelled'].includes(phaseOf(t))) lines.push(`Approval: waiting for the user (${need}; run: hub task approve ${t.id})`);
  else if (t.approvedBy) lines.push(`Approved by: ${t.approvedBy}${t.approvedAt ? ` (${relTime(t.approvedAt, now)})` : ''}`);
  if (needsDeployApproval(t)) lines.push(`Deploy: ready to deploy, waiting for your OK (run: hub task approve ${t.id} deploy)`);
  else if (t.deployApprovedBy) lines.push(`Deploy approved by: ${t.deployApprovedBy}${t.deployApprovedAt ? ` (${relTime(t.deployApprovedAt, now)})` : ''}`);
  if (stopped) lines.push(`Stopped: ${stopped}`);
  else if (t.reviewNotice?.reason) lines.push(`Review: ${t.reviewNotice.reason}`);
  lines.push(...reviewBlocks);
  if (t.details) lines.push('', t.details);
  const links = Object.entries(t.links || {});
  if (links.length) lines.push('', 'Links:', ...links.map(([k, v]) => `  ${k}: ${v}`));
  const reviews = Object.entries(t.reviews || {});
  if (reviews.length || t.githubReview) {
    lines.push('', 'Reviews:', ...reviews.map(([ph, r]) => `  ${ph}: ${String(r.verdict).toUpperCase()} by ${r.by}${r.note ? ` - ${r.note}` : ''}`));
    if (t.githubReview) {
      const gr = t.githubReview;
      lines.push(`  github-pr: ${gr.state || 'REVIEWED'} by ${gr.by}${gr.vendor ? ` (${gr.vendor})` : ''}${gr.merged ? ', merged' : gr.approved ? ', approved' : ''}`);
    }
  }
  if (t.metrics) {
    const m = t.metrics;
    lines.push(
      '',
      'Pilot metrics:',
      `  builder: ${m.builder || 'unknown'}${m.builderVendor ? ` (${m.builderVendor})` : ''}   reviewer: ${m.reviewer || 'none'}${m.reviewerVendor ? ` (${m.reviewerVendor})` : ''}`,
      `  phases: ${(m.phasesUsed || []).join(' -> ') || 'none'}   review rounds: ${m.reviewRounds ?? 0}   CI failures: ${m.ciFailures ?? 0}`,
      ...(m.startToMergeMs != null ? [`  start-to-merge: ${Math.round(m.startToMergeMs / 1000)}s`] : []),
      ...(m.prLink ? [`  PR: ${m.prLink}`] : []),
      ...(m.followUpTasks?.length ? [`  follow-ups: ${m.followUpTasks.join(', ')}`] : []),
    );
  }
  if (t.lastHandoff) lines.push('', 'Last handoff:', indent(fmtHandoff(t.lastHandoff, now), '  '));
  if (t.summary) lines.push('', `Done summary: ${t.summary}`);
  if (events.length) lines.push('', 'History (when, who, role, what):', ...events.map((e) => fmtEvent(e, now)));
  return { t: { ...t, events, ...(stopped && { stopped }), ...(reviewBlocks.length && { reviewBlocks }) }, text: lines.join('\n') };
}

function fmtMemory(m) {
  const findings = m?.findings || [];
  const questions = m?.questions || [];
  if (!m || (!m.decisions.length && !m.gotchas.length && !findings.length && !questions.length)) return '';
  const out = ['Project memory (what every AI should know; full text: hub show <id>):'];
  const all = (n) => (n.project ? '' : ' (all projects)');
  for (const n of m.decisions) out.push(`  ${n.id}  [decision] ${n.title}${all(n)}`);
  for (const n of m.gotchas) out.push(`  ${n.id}  [gotcha] ${n.title}${all(n)}`);
  for (const n of findings) out.push(`  ${n.id}  [finding, ${n.severity || 'medium'}, open] ${n.title}${all(n)}`);
  for (const n of questions) out.push(`  ${n.id}  [open question] ${n.title}${all(n)}  (answer: hub note answer ${n.id} "...")`);
  return out.join('\n');
}

async function runnerAvailability(agents, config, options) {
  const out = new Set(agents.filter((a) => a.status === 'out').map((a) => a.name));
  return Object.fromEntries(await Promise.all(RUNNER_ORDER.map(async (agent) => [
    agent, out.has(agent) ? { available: false, reason: 'out of usage' }
      : await localRunnerAvailability(agent, { config, ...options }),
  ])));
}

function withRunnerAvailability(agent, local) {
  if (!Object.hasOwn(local, agent.name)) return agent;
  const localAvailability = local[agent.name];
  const status = agent.status === 'available' && !localAvailability.available ? 'unavailable' : agent.status;
  return { ...agent, status, localAvailability };
}

function fmtAgent(a, now) {
  const plan = a.plan ? `  [${a.plan}]` : '';
  if (a.status === 'out') {
    const until = a.until ? `until ${when(a.until)} (${relTime(a.until, now)})` : 'until further notice';
    const since = a.outSince ? `since ${when(a.outSince)}, ` : '';
    return `${a.name.padEnd(12)} OUT of usage ${since}${until}${a.note ? ` - ${a.note}` : ''}${plan}`;
  }
  if (a.localAvailability?.reason && !(a.status === 'never' && a.localAvailability.reason === 'not installed')) {
    return `${a.name}: ${a.localAvailability.reason}${plan}`;
  }
  if (a.status === 'never') return `${a.name.padEnd(12)} hasn't used the hub yet${plan}`;
  // An allowance of its plan used up while another has room (Antigravity's Gemini and Claude allowances).
  const held = Object.entries(a.allowanceOut || {}).map(([id, at]) => [id, toDate(at)]).filter(([, at]) => at && at > now);
  const allowances = held.length ? `; ${held.map(([id, at]) => `${ALLOWANCES[a.name]?.find((x) => x.id === id)?.label || id} allowance used up until ${when(at)} (${relTime(at, now)})`).join(', ')}` : '';
  return `${a.name.padEnd(12)} available${a.lastSeen ? ` (last worked ${relTime(a.lastSeen, now)})` : ''}${allowances}${plan}`;
}

/** GH-52: what the hub can't reach (every computer), or why it couldn't tell. */
async function readOutages(h) {
  try {
    return { list: await listOutages(h) };
  } catch (e) {
    return { list: [], error: e.message };
  }
}

function outageLines({ list, error }, now) {
  if (error) return [`Couldn't check what the hub can't reach: ${error}`, ''];
  const lines = formatOutages(list, now);
  return lines.length ? [...lines, ''] : [];
}

function fmtHandoff(h, now) {
  const lines = [`${h.agent}, ${relTime(h.at, now)}:`, `  Did:  ${h.summary}`];
  if (h.next) lines.push(`  Next: ${h.next}`);
  return lines.join('\n');
}

function fmtStatus(s, now) {
  const out = [`Project: ${s.project}`, ''];
  out.push('Agents:');
  if (s.agents.length) for (const a of s.agents) out.push('  ' + fmtAgent(a, now));
  else out.push('  (none have checked in yet)');
  out.push('');
  out.push('Last handoff:');
  out.push(s.lastHandoff ? indent(fmtHandoff(s.lastHandoff, now), '  ') : '  (none yet)');
  out.push('');
  out.push(`In progress (${s.claimed.length}):`);
  for (const t of s.claimed) out.push('  ' + fmtTask(t, now));
  if (!s.claimed.length) out.push('  (nothing)');
  out.push('');
  out.push(`To do (${s.todo.length}):`);
  for (const t of s.todo.slice(0, 10)) out.push('  ' + fmtTask(t, now));
  const extraNotices = s.todo.slice(10).filter((t) => t.reviewDropped || t.reviewNotice || t.pendingReviewPost);
  for (const t of extraNotices) out.push('  ' + fmtTask(t, now));
  if (s.todo.length > 10 + extraNotices.length) out.push(`  ...and ${s.todo.length - 10 - extraNotices.length} more (hub tasks)`);
  if (!s.todo.length) out.push('  (nothing)');
  const others = Object.entries(s.otherProjects);
  if (others.length) {
    out.push('');
    out.push('Other projects with open tasks: ' + others.map(([p, n]) => `${p} (${n})`).join(', '));
  }
  return out.join('\n');
}

function noteBadge(n) {
  const bits = [n.type && n.type !== 'note' ? n.type : null, n.severity, n.status && n.status !== 'active' ? n.status : null,
    n.confidence].filter(Boolean);
  return bits.length ? `[${bits.join(', ')}] ` : '';
}

function fmtNote(n, now, full = false) {
  const head = `${n.id}  ${noteBadge(n)}${n.title}${n.tags?.length ? `  [${n.tags.join(', ')}]` : ''}  (${n.agent || 'someone'}, ${relTime(n.createdAt, now)}${n.project ? `, ${n.project}` : ', all projects'}${n.version > 1 ? `, edited v${n.version}` : ''})`;
  if (!full) {
    const preview = n.body.replace(/\s+/g, ' ').slice(0, 140);
    return preview ? `${head}\n    ${preview}${n.body.length > 140 ? '...' : ''}` : head;
  }
  const extra = [
    n.source ? `Source: ${n.source}` : null,
    n.taskIds?.length ? `Tasks: ${n.taskIds.join(', ')}` : null,
    n.replaces ? `Amends: ${n.replaces}` : null,
    n.supersededBy ? `Amended by: ${n.supersededBy} (this one is no longer in force)` : null,
  ];
  const tail = [];
  if (n.evidence?.length) tail.push('', 'Evidence:', ...n.evidence.map((e) => `  - (${e.method}, ${e.agent}) ${e.detail}`));
  if (n.type === 'question') tail.push('', n.status === 'answered' ? `Answer (${n.answeredBy}): ${n.answer}${n.settledBy ? `  [settled by ${n.settledBy}]` : ''}` : `Still open. Answer it: hub note answer ${n.id} "..."`);
  return [head, ...extra, '', n.body, ...tail].filter((x) => x !== null).join('\n');
}

/** Resolves a user-typed path; handles ~ (which Windows PowerShell may pass through unexpanded) and stray quotes. */
/** Adds or updates the knowledge-base entry for each AI tool. */
async function addAgentProfiles(h) {
  const results = [];
  const accounts = await h.agentAccounts();
  for (const p of AGENT_PROFILES) {
    results.push(await h.upsertNote({
      key: `agent-profile:${p.agent}`, title: p.title, body: profileBody(p, accounts[p.agent]), tags: [...PROFILE_TAGS, p.agent], type: 'reference',
      confidence: 'confirmed', evidence: PROFILE_EVIDENCE, method: 'tested',
    }));
  }
  return results;
}

function parseHookInput(text) {
  try {
    const v = JSON.parse(String(text || '').trim() || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

function readStdin(ms = 2000) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks = [];
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8')); };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    process.stdin.on('data', (d) => chunks.push(d));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); timer.unref?.(); })])
    .finally(() => clearTimeout(timer));
}

const usagePath = () => path.join(hubDir(), 'claude-usage.json');
/** Claude's usage as last seen by the status line, or null if unknown or older than maxAgeMs. */
export function readUsage(now = new Date(), maxAgeMs = USAGE_TTL_MS) {
  try {
    const u = readClaudeSnapshot();
    if (!u) return null;
    const timestamp = Object.hasOwn(u, 'observedAt') ? u.observedAt : u.at;
    if (timestamp == null) return null;
    const age = now - new Date(timestamp);
    if (!Number.isFinite(age) || age < 0 || age >= maxAgeMs) return null;
    return u;
  } catch {
    return null;
  }
}
/** The usage limit Claude is closest to hitting, if it's high: { pct, window, resetsAt }. */
export function usageAlert(u, { fiveHour = 90, week = 95 } = {}) {
  if (!u) return null;
  const five = u.five_hour?.used_percentage;
  const seven = u.seven_day?.used_percentage;
  if (typeof five === 'number' && five >= fiveHour) return { pct: Math.round(five), window: '5-hour', resetsAt: u.five_hour.resets_at };
  if (typeof seven === 'number' && seven >= week) return { pct: Math.round(seven), window: 'weekly', resetsAt: u.seven_day.resets_at };
  return null;
}
const resetTime = (epoch) => (epoch ? new Date(epoch * 1000) : null);

function gitChanges(dir) {
  // AH-0241: as the operator (brokered), never run git in an AI's folder; the handoff says "unknown".
  if (process.env.HUB_BROKERED === '1') return null;
  // AH-0266: elsewhere, only with fsmonitor and hooks off, and not at all when the repository's own
  // config could make git run a program.
  return safeGitStatus(dir);
}

const hookStatePath = () => path.join(hubDir(), 'hook-state.json');
function readHookState() {
  try {
    return JSON.parse(fs.readFileSync(hookStatePath(), 'utf8'));
  } catch {
    return {};
  }
}
function writeHookState(state) {
  try {
    fs.mkdirSync(path.dirname(hookStatePath()), { recursive: true });
    fs.writeFileSync(hookStatePath(), JSON.stringify(state));
  } catch {
    // not important
  }
}

export function expandHome(p, cwd = process.cwd()) {
  let s = String(p).trim().replace(/^(['"])(.*)\1$/, '$2');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(cwd, s);
}

const firstLineOf = (s) => String(s || '').split(/\r?\n/).find((l) => l.trim()) || 'unknown error';

function requireAgent(values) {
  const a = values.agent || process.env.HUB_AGENT;
  if (!a) {
    throw new HubError(
      `Say which AI you are: add --agent <name> (${KNOWN_AGENTS.join(', ')}), or set HUB_AGENT.`
    );
  }
  return a;
}

function needArg(value, example) {
  if (!value) throw new HubError(`Missing argument. Example: ${example}`);
  return value;
}

/** The lines of hub setup-agents' output that say something didn't work, as notes for hub update to show. */
export function setupProblems(output) {
  return String(output || '').split(/\r?\n/).filter((l) => /: (failed|skipped, because|skipped: )/.test(l)).map((l) => `Note: ${l.trim()}`);
}

/**
 * What's waiting on the user: open questions, deploys since they last looked, and tasks the hub
 * stopped on. With person, this counts as the user looking (deploys after now are new next time).
 */
export async function forYou(hub, project, now, { person = false, read = readConfig, write = writeConfig } = {}) {
  const config = read() || {};
  const since = config.userLastLooked ? new Date(config.userLastLooked) : null;
  const [questions, proj, open, sharedCfg] = await Promise.all([
    hub.listNotes({ type: 'question', project, limit: 50 }).catch(() => []),
    hub.getProject(project).catch(() => null),
    hub.openTasks(project).catch(() => []),
    hub.configWithShared ? hub.configWithShared(config).catch(() => config) : Promise.resolve(config),
  ]);
  const asks = questions.filter((n) => n.status === 'open');
  const deploys = (proj?.deploys || []).map((d) => ({ ...d, at: d.at?.toDate ? d.at.toDate() : new Date(d.at) })).filter((d) => !since || d.at > since);
  const unapproved = open.filter((t) => needsApproval(t));
  const readyDeploy = open.filter((t) => !needsApproval(t) && needsDeployApproval(t));
  const limits = reviewLimits(sharedCfg);
  const stopped = open.map((task) => ({ task, reason: taskStopReason(task, limits) })).filter((row) => row.reason);
  const lines = [];
  if (asks.length || deploys.length || unapproved.length || readyDeploy.length || stopped.length) lines.push('For you (the user):');
  for (const n of asks) lines.push(`  Question ${n.id}: ${n.title}${n.taskIds?.length ? ` (${n.taskIds.join(', ')})` : ''}   answer: hub note answer ${n.id} "..."`);
  for (const d of deploys) lines.push(`  Deployed ${relTime(d.at, now)}: ${d.what} (${d.task}, by ${d.by})`);
  for (const t of unapproved) lines.push(`  Approve ${t.id}: ${t.title} (${approvalReason(t)})   hub task approve ${t.id}`);
  for (const t of readyDeploy) lines.push(`  Deploy ${t.id}: ${t.title} (ready to deploy, waiting for your OK)   hub task approve ${t.id} deploy`);
  for (const { task, reason } of stopped) lines.push(`  Stopped: ${task.id} ${task.title}: ${reason}`);
  if (person) {
    try { write({ ...config, userLastLooked: now.toISOString() }); } catch { /* never fails the command */ }
  }
  return { lines, data: { questions: asks.map((n) => ({ id: n.id, title: n.title, tasks: n.taskIds })), deploys, needsApproval: unapproved.map((t) => t.id), readyToDeploy: readyDeploy.map((t) => t.id), stopped: stopped.map(({ task }) => task.id) } };
}

/** Commands after which the hub starts the next AI job (AH-0013): anything that changes a task or who can work. */
const DISPATCH_AFTER = {
  add: true, done: true, claim: true, start: true, handoff: true, release: true, out: true, back: true,
  loop: ['on'], task: ['new', 'phase', 'review', 'approve'], note: ['answer', 'edit'], github: ['sync'], hook: ['stop-failure'],
};

/**
 * AH-0232: a person-only command also checks that hub isn't running inside an AI's hub job, which an
 * AI could otherwise hide by unsetting HUB_AGENT. Refuses with HUB_RUN_ID set, inside a sandbox (where
 * other processes are hidden), under a job's process or supervisor, or when it can't tell (fail closed).
 * ctx.personProbe (or setPersonProbeForTests) replaces the process checks in tests.
 */
let defaultPersonProbe = null;
export function setPersonProbeForTests(probe) {
  defaultPersonProbe = probe;
}
/**
 * GH-353: the monthly workflow review only suggests changes. While its job runs (or an AI has it
 * claimed), an AI can't change a shared setting: any AI while the job runs, since a job's hub
 * commands can't always be told apart (a brokered job, or one that dropped HUB_RUN_ID), and the
 * AI that claimed it. The person, in their own terminal, always can.
 */
async function refuseDuringReportJob(h, key, values, ctx) {
  const ai = String(values.agent || process.env.HUB_AGENT || '').trim().toLowerCase();
  if (!ctx.viaMcp && !ai && !process.env.HUB_RUN_ID) return;
  for (const { task, live, agent } of await h.activeReportTasks()) {
    if (live || (ai && agent === ai)) {
      throw new HubError(`${task.id}, the monthly workflow review, is ${live ? `running (${agent || 'an AI'})` : `claimed by ${agent}`}. The review only suggests changes, so no AI changes ${key} or any other shared setting until it finishes. `
        + 'Record the change as a question for the person instead: hub note "..." --type question' + (task.id ? ` --task ${task.id}` : '') + '.');
    }
  }
}

function refuseInsideJob(what, ctx) {
  if (process.env.HUB_RUN_ID) throw new HubError(`${what} is for a person; this runs inside a hub job (HUB_RUN_ID is set).`);
  const person = personSettings(readConfig());
  const probe = ctx.personProbe || defaultPersonProbe || { sandbox: () => inSandbox(), job: () => insideHubJob() };
  // AH-0241: the operator's uid is the primary check once AI jobs run as their own user.
  if (person.operatorUid !== null) {
    const uid = probe.uid ? probe.uid() : process.getuid?.();
    if (uid === undefined) throw new HubError(`${what} is for a person, and person.operatorUid is set, but this system has no user IDs to check. Remove person.operatorUid from ~/.agent-hub/config.json here.`);
    if (uid !== person.operatorUid) throw new HubError(`${what} is for a person; this runs as user ID ${uid}, not the operator's (person.operatorUid ${person.operatorUid}).`);
  }
  if (!person.checkProcesses) return;
  const off = 'If that is wrong on this computer (for example hub runs in a container on purpose), set person.checkProcesses to false in ~/.agent-hub/config.json.';
  const sb = probe.sandbox();
  if (sb.sandbox) throw new HubError(`${what} is for a person; hub is running inside a sandbox (${sb.why}), so it can't tell whether this is an AI's job. ${off}`);
  const j = probe.job();
  if (j.job) throw new HubError(`${what} is for a person; this runs inside a hub job (${j.job.agent} process ${j.job.pid}).`);
  if (j.problem) throw new HubError(`${what} is for a person, and hub can't check that this isn't an AI's job: ${j.problem}. ${off}`);
}

/**
 * AH-0167: --force on hub task phase, hub done and hub task review skips a review gate or records a
 * review no AI may give (its own work, or out of turn). Only a person can do that, at a terminal,
 * not inside an AI's job and not under an AI's name; it's recorded as the user's.
 */
/** GH-349: true when a person runs this in a terminal (not an AI, not inside a hub job). */
function asPerson(values, ctx, what) {
  if (!isInteractivePerson(ctx, values)) return false;
  try { refuseInsideJob(what, ctx); return true; } catch { return false; }
}

function forceAgent(values, ctx, what) {
  if (!values.force) return requireAgent(values);
  if (ctx.viaMcp || values.agent || process.env.HUB_AGENT) {
    throw new HubError(`${what} --force skips the review by another AI, so only the person can use it. An AI waits for the review instead (or hands the task off). The person runs it in a terminal, without --agent.`);
  }
  requireInteractivePerson(ctx, values, `${what} --force`);
  refuseInsideJob(`${what} --force`, ctx);
  return 'user';
}

/**
 * Runs one hub command; then, for a person's or an AI's real command (ctx.dispatch), notes which
 * folder this project is in and starts the next AI jobs if the command changed a task.
 * @param {string[]} argv
 * @param {{ getHub: () => Hub, print?: (s: string) => void, cwd?: string, now?: () => Date, dispatch?: boolean }} ctx
 */
export async function run(argv, ctx) {
  const state = {};
  const result = await runCommand(argv, ctx, state);
  if (ctx.dispatch && !state.dryRun && !state.handledDispatch) await afterCommand(argv, ctx, state);
  return result;
}

/** The temp folders whose projects are never recorded: what's in them is thrown away (GH-392). */
export function tempFolders({ platform = process.platform, tmpdir = os.tmpdir() } = {}) {
  return [...new Set([tmpdir, ...(platform === 'win32' ? [] : ['/tmp', '/var/tmp'])].filter(Boolean))];
}

/**
 * True when `dir` is one of `roots` or inside one. Each is compared both as written and with its
 * links resolved (on macOS /tmp is a link to /private/tmp, and a folder that's gone can't be resolved).
 */
export function insideAny(dir, roots) {
  const forms = (p) => {
    const out = [path.resolve(p)];
    try { out.push(fs.realpathSync.native(p)); } catch { /* gone: as written only */ }
    return out;
  };
  const inside = (d, r) => {
    const rel = path.relative(r, d);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const ds = forms(dir);
  return roots.some((root) => forms(root).some((r) => ds.some((d) => inside(d, r))));
}

/** Remembers where a project's folder is on this computer (only when the folder itself says which project). */
export function rememberFolder(values, cwd, { env = process.env, read = readConfig, write = writeConfig, temp = tempFolders() } = {}) {
  if (values.project || env.HUB_PROJECT) return null;
  const top = gitTop(cwd);
  if (!top) return null;
  // GH-392: a throwaway copy in a temp folder is never recorded, so it can't leave an entry behind.
  if (insideAny(top, temp)) return null;
  const project = normalizeName(path.basename(top) || 'general', 'project');
  const config = read() || {};
  if (config.projectFolders?.[project] === top) return project;
  write({ ...config, projectFolders: { ...(config.projectFolders || {}), [project]: top } });
  return project;
}

/** Every job reservation on this computer. Throws when one can't be read, so a move never guesses. */
export function readReservations(dir = jobsDir()) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => /^res-.*\.json$/.test(f));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new HubError(`Couldn't list job reservations in ${dir}: ${e.message}`);
  }
  const out = [];
  for (const f of names) {
    let text;
    try {
      text = fs.readFileSync(path.join(dir, f), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue; // the job finished while we looked
      throw new HubError(`Couldn't read job reservation ${f}: ${e.message}`);
    }
    try {
      out.push(JSON.parse(text));
    } catch {
      throw new HubError(`Job reservation ${f} isn't valid JSON, so hub can't tell which project it's for.`);
    }
  }
  return out;
}

/** Gives every file under `to` the owner and group its twin under `from` has. Throws if one can't be kept. */
export function keepOwners(from, to, { lstat = fs.lstatSync, lchown = fs.lchownSync, readdir = fs.readdirSync } = {}) {
  const a = lstat(from);
  const b = lstat(to);
  if (a.uid !== b.uid || a.gid !== b.gid) {
    try {
      lchown(to, a.uid, a.gid);
    } catch (e) {
      throw new Error(`${to}: ${e.code || e.message}`);
    }
  }
  if (a.isDirectory()) for (const f of readdir(from)) keepOwners(path.join(from, f), path.join(to, f), { lstat, lchown, readdir });
}

/**
 * AH-0266: the named entries a folder passes on to what's made in it (its default ACL), as a setfacl
 * spec with X (search only on folders), e.g. "u:srvadmin:rwX,g:hub-ai:rwX". Empty when it has none,
 * on systems without ACL tools, and off Linux.
 */
export function inheritedAcl(dir, { run = execFileSync, platform = process.platform } = {}) {
  if (platform !== 'linux') return '';
  let text;
  try {
    text = run('getfacl', ['-p', '-c', '-E', '-d', dir], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
  return String(text).split('\n')
    .map((l) => /^(?:default:)?(user|group):([^:]+):([rwx-]{3})$/.exec(l.trim().split(/\s/)[0]))
    .filter(Boolean)
    .map(([, kind, who, perms]) => `${kind === 'user' ? 'u' : 'g'}:${who}:${perms.replace('x', 'X')}`)
    .join(',');
}

/**
 * Gives a folder tree the entries `spec` names, and its folders the same as inherited entries, so
 * both the person and the AI account can change everything in a project moved into the shared
 * projects folder (the installer sets these only on that folder itself). Runs as the person moving
 * it, on files they own; links are never followed (-P, lstat).
 */
export function shareTree(top, spec, { run = execFileSync, lstat = fs.lstatSync, readdir = fs.readdirSync } = {}) {
  if (!spec) return;
  run('setfacl', ['-R', '-P', '-m', spec, top], { stdio: ['ignore', 'ignore', 'pipe'] });
  const dirs = [];
  const walk = (p) => {
    if (!lstat(p).isDirectory()) return;
    dirs.push(p);
    for (const f of readdir(p)) walk(path.join(p, f));
  };
  walk(top);
  for (let i = 0; i < dirs.length; i += 200) run('setfacl', ['-P', '-d', '-m', spec, ...dirs.slice(i, i + 200)], { stdio: ['ignore', 'ignore', 'pipe'] });
}

/** The Agent Hub folder the server services run (install.sh --server records it), or null. */
export function serverInstallDir(file = path.join(hubDir(), 'server.json')) {
  try {
    const dir = JSON.parse(fs.readFileSync(file, 'utf8')).installDir;
    return typeof dir === 'string' && path.isAbsolute(dir) ? dir : null;
  } catch {
    return null;
  }
}

/**
 * AH-0266: moves a project's working folder (for example into the shared projects folder) and
 * updates projectFolders. Refuses while a job for the project is reserved or running here, when the
 * destination exists, or when the folder has a different name (the hub names a project after its folder).
 */
export async function moveProjectFolder(name, dest, { read = readConfig, write = writeConfig, reservations = readReservations, lock = async () => () => {}, share = shareTree, inherited = inheritedAcl, hubRoot = ROOT, installDir = serverInstallDir() } = {}) {
  const project = normalizeName(name, 'project');
  // Hold the dispatch lock for the whole move, so no job can be started for the old folder meanwhile.
  const unlock = await lock();
  if (!unlock) throw new HubError('Another hub process is starting jobs on this computer right now. Try again in a moment.');
  try {
    const config = read() || {};
    const from = config.projectFolders?.[project];
    if (!from) throw new HubError(`This computer has no folder for project "${project}" (projectFolders in ~/.agent-hub/config.json).`);
    const to = path.resolve(dest);
    // The hub's own code (this checkout) runs the operator's hub and its services: an AI account must
    // never be able to change it, so it never moves into a folder the AI account shares.
    const same = (a, b) => { try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(a) === path.resolve(b); } };
    if (same(from, hubRoot) || (installDir && same(from, installDir))) throw new HubError(`${from} is the copy of Agent Hub that runs hub on this computer, so it stays where it is. For AI work on the agent-hub project, clone a separate copy into ${path.dirname(to)} and use that.`);
    if (path.basename(to) !== path.basename(from)) throw new HubError(`Keep the folder's name: the hub names a project after its folder. Use .../${path.basename(from)}.`);
    if (fs.existsSync(to)) throw new HubError(`${to} already exists. Choose a new folder.`);
    if (!fs.existsSync(path.dirname(to))) throw new HubError(`${path.dirname(to)} doesn't exist. Create it first (the installer's --server step makes /srv/agent-hub/projects).`);
    if (hasLinkedWorktrees(from)) throw new HubError(`${from} is a git worktree or has linked worktrees (git worktree list); moving it would break them. Remove them first (git worktree remove), then move it.`);
    const busy = reservations().filter((r) => r?.project === project);
    if (busy.length) throw new HubError(`A job for "${project}" is running or starting here (${busy.map((r) => r.runId).join(', ')}). Wait for it to finish, or run hub pause first.`);
    // A folder that passes entries on (the shared projects folder) gets them on the whole project
    // first, while it's still in the old place: a rename keeps a folder's own permissions.
    const spec = inherited(path.dirname(to));
    if (spec) {
      try {
        share(from, spec);
      } catch (e) {
        throw new HubError(`Couldn't give ${from} the permissions ${path.dirname(to)} passes on (${spec}): ${String(e.stderr || e.message).trim()}. Nothing was moved. Files someone else owns in it can stop this; that owner (or root) can run: setfacl -R -m ${spec} ${from}`);
      }
    }
    try {
      fs.renameSync(from, to);
    } catch (e) {
      if (e.code !== 'EXDEV') throw new HubError(`Couldn't move ${from} to ${to}: ${e.message}`);
      // Another disk: copy everything (git files included), give every copy its original owner, and
      // only then remove the old folder. If owners can't be kept (only root may give files away),
      // the copy is removed and the old folder stays, so no AI account loses access to its files.
      fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
      try {
        keepOwners(from, to);
      } catch (err) {
        fs.rmSync(to, { recursive: true, force: true });
        throw new HubError(`${from} and ${to} are on different disks, and the copy couldn't keep each file's owner (${err.message}). Nothing was moved. Run the move as a user that can (root), or choose a folder on the same disk.`);
      }
      fs.rmSync(from, { recursive: true, force: true });
    }
    write({ ...config, projectFolders: { ...(config.projectFolders || {}), [project]: to } });
    return { project, from, to };
  } finally {
    await unlock();
  }
}

/**
 * GH-392: forgets this computer's folder entry for a project (projectFolders), for example one whose
 * folder was a throwaway copy that's gone. Never touches the folder itself or the project's tasks.
 * Refuses while a job for the project is reserved or running here.
 */
export async function forgetProjectFolder(name, { read = readConfig, write = writeConfig, reservations = readReservations, lock = async () => () => {}, exists = fs.existsSync } = {}) {
  const project = normalizeName(name, 'project');
  // Hold the dispatch lock, so no job can be started for the project while its entry goes.
  const unlock = await lock();
  if (!unlock) throw new HubError('Another hub process is starting jobs on this computer right now. Try again in a moment.');
  try {
    const config = read() || {};
    const folders = config.projectFolders || {};
    if (!Object.hasOwn(folders, project)) throw new HubError(`This computer has no folder for project "${project}" (projectFolders in ~/.agent-hub/config.json). See them with:  hub project`);
    const busy = reservations().filter((r) => r?.project === project);
    if (busy.length) throw new HubError(`A job for "${project}" is running or starting here (${busy.map((r) => r.runId).join(', ')}). Wait for it to finish, or run hub pause first.`);
    const folder = folders[project];
    const rest = { ...folders };
    delete rest[project];
    write({ ...config, projectFolders: rest });
    return { project, folder, folderExists: Boolean(folder) && exists(folder) };
  } finally {
    await unlock();
  }
}

/** GH-392: this computer's project folders that no longer exist, as [[project, folder]]. */
export function missingProjectFolders(folders = {}, exists = fs.existsSync) {
  return Object.keys(folders).sort().filter((p) => folders[p] && !exists(folders[p])).map((p) => [p, folders[p]]);
}

function githubDispatchEnv(mode, env = process.env) {
  return mode ? { ...env, HUB_GITHUB: mode } : env;
}

async function afterCommand(argv, ctx, state = {}) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true }));
  } catch {
    return;
  }
  const [cmd, sub] = positionals;
  try {
    // GH-392: forgetting a project from inside its folder must not record it again straight away.
    if (!(cmd === 'project' && String(sub || '').toLowerCase() === 'forget')) rememberFolder(values, ctx.cwd || process.cwd());
  } catch {
    // never fails the command
  }
  const when = DISPATCH_AFTER[cmd];
  if (!when || (Array.isArray(when) && !when.includes(sub)) || (cmd === 'ask' && values['no-run'])) return;
  const result = await dispatchAfterCommand(ctx, state.githubMode);
  if (values.json || cmd === 'hook') return; // keep machine-readable output clean
  const print = ctx.print || ((s) => console.log(s));
  const lines = dispatchLines(result);
  if (lines.length) print(lines.join('\n'));
}

function dispatchAfterCommand(ctx, mode, now = (ctx.now || (() => new Date()))(), reasons) {
  return (ctx.dispatchJob || dispatch)(ctx.getHub(), { ...ctx.runnerOptions, env: githubDispatchEnv(mode, ctx.runnerOptions?.env), now, reasons });
}

function dispatchLines({ started, notes }) {
  return [
    ...started.map((j) => `Started ${j.agent} on ${j.kind === 'review' ? 'the review of ' : j.kind === 'rework' ? 'the changes to ' : ''}${j.task} in the background (log: ${j.log}).`),
    ...notes.map((n) => `Note: ${n}`),
  ];
}

function localJobSnapshot(ctx, config, tasks, now) {
  return jobSnapshot({
    settings: jobSettings(config), tasks, folders: config?.projectFolders,
    scan: ctx.jobs?.scan(jobSettings(config)), liveLease: (run) => ctx.getHub().liveRun(run, now),
  });
}

/** Runs one hub command (without the after-command steps). */
async function runCommand(argv, ctx, state = {}) {
  const print = ctx.print || ((s) => console.log(s));
  const cwd = ctx.cwd || process.cwd();
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    throw new HubError(`${e.message}\nRun hub help for the list of commands.`);
  }
  const { values, positionals } = parsed;
  const [cmd = 'help', ...args] = positionals;
  // AH-0241: run by the job broker (directly or from a hub mcp tool), only job commands.
  if (process.env.HUB_BROKERED === '1' && !JOB_COMMANDS.includes(cmd)) {
    throw new HubError(`hub ${cmd} isn't available inside an AI job (AH-0241). Ask the person to run it.`);
  }
  // AH-0167: inside a hub job, an AI can't act under another AI's name (for example to review its own work).
  const jobAgent = String(process.env.HUB_AGENT || '').trim().toLowerCase();
  if (process.env.HUB_RUN_ID && jobAgent && values.agent && String(values.agent).trim().toLowerCase() !== jobAgent) {
    throw new HubError(`This hub job is ${jobAgent}'s, so it can't run hub as ${values.agent}. Use --agent ${jobAgent}.`);
  }
  if (values['dry-run'] && !(cmd === 'github' && args[0]?.toLowerCase() === 'link')) {
    throw new HubError('--dry-run is supported by hub github link.');
  }
  state.dryRun = values['dry-run'];
  const clock = ctx.now || (() => new Date());
  const now = clock();
  const project = () => resolveProject(values.project, cwd);
  const emit = (data, text) => print(values.json ? JSON.stringify(data, null, 2) : text);
  // AH-0115: text recalled from the hub (notes, handoffs, history, imported GitHub text) is shown
  // to AIs under a label that says it is data, not instructions, with harness-style tags defused.
  const emitRecalled = (data, text) => print(values.json ? JSON.stringify(data, null, 2) : labelRecalled(text));
  const hub = () => ctx.getHub();
  const limit = values.limit ? Math.max(1, Number(values.limit) || 10) : undefined;
  let ghClient = null;
  const gh = () => ghClient || (ghClient = ctx.getGitHub ? ctx.getGitHub() : new GitHub());
  const envMode = values['no-github'] ? 'off' : restrictedGitHubMode(process.env.HUB_GITHUB);
  const jobMode = ctx.viaMcp && ctx.jobGitHubMode && envMode !== 'off'
    ? await ctx.jobGitHubMode(project()) : null;
  const githubMode = strictestGitHubMode(jobMode, envMode);
  state.githubMode = githubMode;
  // GH-350: before a move that needs passing CI (workflows.requireCi), read the pull request's
  // automatic tests from GitHub, so the hub decides on the latest result. Never fails the command.
  const refreshCi = async (taskId, to) => {
    if (process.env.HUB_CLOUD === '1' || githubMode === 'off' || !taskId) return [];
    try {
      const task = await hub().getTask(taskId);
      if (!ciCheckPoint(phaseOf(task), String(to || '').trim().toLowerCase()) || !prLinks(task).length) return [];
      await checkTaskCi(hub(), gh(), task);
      return [];
    } catch (e) {
      return [`Couldn't read the automatic tests (CI) from GitHub: ${e.message}`];
    }
  };
  const projectAllowedPrRepos = async (projectName, cfg = readConfig()) => {
    const proj = await hub().getProject(projectName);
    const folders = cfg?.projectFolders || {};
    let originUrl = '';
    try {
      const dir = folders[projectName] || (projectName === project() ? cwd : '');
      originUrl = dir ? (readOriginUrl(dir) || '') : '';
    } catch {
      originUrl = '';
    }
    return allowedPrRepos({
      configuredRepos: cfg?.reviewPacket?.allowedRepos,
      projectRepo: proj?.github?.repo || null,
      originUrl,
    });
  };
  const allowedTaskPrs = async (task, cfg = readConfig()) => {
    const links = taskPrLinks(task);
    if (!links.length) return [];
    const allowed = new Set(await projectAllowedPrRepos(task.project, cfg));
    return links.filter((l) => allowed.has(l.repo));
  };
  // GH-355: captures the PR head commit when queuing a review so dispatch detects new pushes before starting.
  const readQueuedPrs = async (task, cfg = readConfig()) => {
    if (!task || process.env.HUB_CLOUD === '1' || ['off', 'defer'].includes(githubMode)) return null;
    if (!ctx.getGitHub && (ctx.dispatch === false || ctx.dispatchJob)) return null;
    try {
      const targets = await allowedTaskPrs(task, cfg);
      if (!targets.length) return null;
      const outPrs = [];
      for (const target of targets) {
        const pr = gh().pullRequest
          ? await gh().pullRequest(target.repo, target.number)
          : await gh().api('GET', `repos/${target.repo}/pulls/${target.number}`);
        const sha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim() : '';
        if (sha) outPrs.push({ url: target.url, repo: target.repo, number: target.number, sha });
      }
      return outPrs.length ? outPrs : null;
    } catch {
      return null;
    }
  };
  // After a task changes: update its GitHub issue if the project is linked. Never fails the command.
  const toGitHub = async (ids) => {
    if (githubMode === 'off') return [];
    if (githubMode === 'defer') {
      await markForGitHub(hub(), [].concat(ids));
      return [];
    }
    try {
      return await pushTasks(hub(), gh(), [].concat(ids));
    } catch (e) {
      return [`GitHub not updated (it will be retried by  hub github sync): ${e.message}`];
    }
  };
  const emitTask = async (data, text, ids) => {
    const warnings = [...(data?.guardNotes || []), ...(data?.localPathWarnings || []), ...await toGitHub(ids)];
    return emit(data, [text, ...warnings.map((w) => `Note: ${w}`)].join('\n'));
  };

  if (cmd === 'help' && args[0]) {
    const topic = TOPICS[args[0].toLowerCase()];
    if (!topic) throw new HubError(`No guide called "${args[0]}". Guides:\n${topicList()}`);
    return print(topic.text);
  }
  if (values.version || cmd === 'version') {
    const v = hubVersion();
    return emit(v, v.text);
  }
  if (values.help || cmd === 'help') return print(HELP);

  switch (cmd) {
    case 'protocol':
      return print(protocolText(values.agent || process.env.HUB_AGENT || null));

    case 'setup-project': {
      const results = setupProject(cwd);
      return emit(
        results,
        results.map((r) => `${r.file}: ${r.result}`).join('\n') +
          '\n\nEvery agent that opens this folder will now follow the hub rules.\n' +
          'For a tool that reads none of these files, start its session with: "Run hub protocol and follow it."'
      );
    }

    case 'config': {
      const [action = 'list', key, value] = args;
      const fmtVal = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));
      const by = values.agent || process.env.HUB_AGENT || 'user';
      // GH-349: shared settings live in the hub database; without a connection, list this computer's.
      const loadConfig = async () => {
        try {
          const h = hub();
          const [config, changes] = await Promise.all([h.configWithShared(), h.sharedChanges()]);
          return { config, changes, note: null };
        } catch (e) {
          return { config: readConfig(), changes: {}, note: `Shared settings not read (${e.message}); showing defaults for them.` };
        }
      };
      if (action === 'help') {
        if (args.length > 2) throw new HubError('Use hub config help, or hub config help <key>.');
        const { config, changes, note } = await loadConfig();
        const entries = settingsHelp(listConfigSettings(config).settings, { key: key || null, changes });
        return emit({ settings: entries, ...(note && { note }) }, [formatSettingsHelp(entries, { full: Boolean(key) }), ...(note ? [`Note: ${note}`] : [])].join('\n'));
      }
      if (action === 'history') {
        const rows = await hub().settingHistory({ key: key || null });
        return emit(rows, rows.length ? rows.map((r) => `${r.at.toISOString().slice(0, 16).replace('T', ' ')}  ${r.by}${r.askedBy ? ` (asked by ${r.askedBy})` : ''}  ${r.action} ${r.key}: ${fmtVal(r.previous)} -> ${fmtVal(r.value)}`).join('\n') : 'No changes to shared settings yet.');
      }
      if (action === 'list' && args.length <= 1) {
        const { config, note } = await loadConfig();
        const data = listConfigSettings(config);
        return emit({ ...data, ...(note && { note }) }, [
          ...data.settings.map((setting) => `${setting.key} = ${fmtVal(setting.value)} (${setting.source}${setting.scope === 'shared' ? ', shared' : ''})`),
          ...data.warnings.map((warning) => `Warning: ${warning}`),
          ...(note ? [`Note: ${note}`] : []),
          'What each one does: hub config help [key]',
        ].join('\n'));
      }
      const writeOptions = { ctx: { ...ctx, personCheck: (what) => refuseInsideJob(what, ctx) }, values, now };
      let setting;
      if (key && isSharedSetting(key) && ['get', 'set', 'unset'].includes(action)) {
        const { config, changes } = action === 'get' ? await loadConfig() : { config: await hub().configWithShared(), changes: {} };
        if (action === 'get' && args.length === 2) setting = { ...getConfigSetting(key, config), ...(changes[key] && { lastChanged: changes[key] }) };
        else if ((action === 'set' && args.length === 3) || (action === 'unset' && args.length === 2)) {
          await refuseDuringReportJob(hub(), key, values, ctx);
          const next = checkSharedSetting(key, action === 'set' ? value : undefined, { ...writeOptions, config });
          const saved = await hub().setSharedSetting({ key, value: next, by, askedBy: values['asked-by'] || null, viaMcp: Boolean(ctx.viaMcp), note: values.note || '' });
          setting = { ...getConfigSetting(key, await hub().configWithShared()), previous: saved.previous, by: saved.by, ...(saved.askedBy && { askedBy: saved.askedBy }) };
        } else throw new HubError('Use hub config get <key>, set <key> <value>, or unset <key>.');
      } else if (action === 'get' && args.length === 2) setting = getConfigSetting(key, readConfig());
      else if (action === 'set' && args.length === 3) setting = setConfigSetting(key, value, writeOptions);
      else if (action === 'unset' && args.length === 2) setting = unsetConfigSetting(key, writeOptions);
      else throw new HubError('Use hub config list, help [key], get <key>, set <key> <value>, unset <key>, or history [key].');
      return emit(setting, [
        `${setting.key} = ${fmtVal(setting.value)} (${setting.source}${setting.scope === 'shared' ? ', shared by every computer' : ''})`,
        ...(setting.lastChanged ? [`Last changed by ${setting.lastChanged.by}${setting.lastChanged.askedBy ? ` (asked by ${setting.lastChanged.askedBy})` : ''}`] : []),
        ...(setting.warning ? [`Warning: ${setting.warning}`] : []),
        ...(setting.backup ? [`Backup: ${setting.backup}`] : []),
        ...(action === 'set' || action === 'unset' ? ['What it does: hub config help ' + setting.key] : []),
      ].join('\n'));
    }

    case 'workflow': {
      // GH-349: the workflow table, a friendlier view of the shared workflows.* settings.
      const sub = (args[0] || 'list').toLowerCase();
      const config = await hub().configWithShared();
      const w = safeWorkflowSettings(config);
      const row = (name, def) => `${name}${name === w.default ? ' (default)' : ''}: ${formatSteps(def.steps)}${def.description ? `\n    ${def.description}` : ''}`;
      if (sub === 'list') {
        return emit({ workflows: w.list, default: w.default, forced: w.forced, goesLiveByDefault: w.goesLiveByDefault }, [
          ...Object.entries(w.list).map(([n, d]) => row(n, d)),
          '',
          `Always full for: ${w.forced.join(', ') || 'nothing'} (workflows.forced)`,
          'What each step does and its done check: hub workflow steps',
          `Runbook and deploy run when a task goes live; new tasks go live by default: ${w.goesLiveByDefault ? 'yes' : 'no'} (workflows.goesLiveByDefault)`,
          'Fixed, in every workflow: a different company\'s AI reviews all code; only the person merges and approves deploys.',
          'Change: hub workflow set <name> <steps> [--description "..."] | remove <name> | default <name>   (hub config help workflows.list)',
        ].join('\n'));
      }
      if (sub === 'steps') {
        // GH-350: what each step does and its done check (the workflows.steps setting over the built-in text).
        const order = ['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy'];
        const steps = Object.fromEntries(order.map((p) => [stepLabel(p), stepText(p, config)]));
        return emit({ steps, requireCi: w.requireCi }, [
          ...Object.entries(steps).flatMap(([name, t]) => [`${name}: ${t.does}`, `    Produces: ${t.produces}`, `    Done when: ${t.doneWhen}`]),
          '',
          `The automatic tests (CI) must pass to leave test or move past review: ${w.requireCi ? 'yes' : 'no'} (workflows.requireCi)`,
          'Change the text: hub config set workflows.steps \'{"test": {"doneWhen": "..."}}\'   (hub config help workflows.steps)',
        ].join('\n'));
      }
      if (sub === 'show') {
        const name = needArg(args[1], 'hub workflow show standard').toLowerCase();
        if (!w.list[name]) throw new HubError(`There's no workflow "${name}". Workflows: ${Object.keys(w.list).join(', ')}.`);
        return emit({ name, ...w.list[name] }, row(name, w.list[name]));
      }
      const setShared = (k, v) => run(['config', 'set', k, typeof v === 'string' ? v : JSON.stringify(v),
        ...(values.agent ? ['--agent', values.agent] : []), ...(values['asked-by'] ? ['--asked-by', values['asked-by']] : []), ...(values.note ? ['--note', values.note] : []), ...(values.json ? ['--json'] : [])], ctx);
      if (sub === 'set') {
        const name = needArg(args[1], 'hub workflow set hotfix code,review --description "Urgent one-line fixes"').toLowerCase();
        const steps = validateSteps(needArg(args.slice(2).join(','), `hub workflow set ${name} code,review`), `Workflow "${name}"`);
        const description = values.description ?? w.list[name]?.description ?? '';
        return setShared('workflows.list', { ...w.list, [name]: { description, steps } });
      }
      if (sub === 'remove') {
        const name = needArg(args[1], 'hub workflow remove hotfix').toLowerCase();
        if (!w.list[name]) throw new HubError(`There's no workflow "${name}".`);
        const { [name]: _gone, ...restList } = w.list;
        return setShared('workflows.list', restList);
      }
      if (sub === 'default') return setShared('workflows.default', needArg(args[1], 'hub workflow default standard'));
      throw new HubError('Use hub workflow list | show <name> | set <name> <steps> [--description "..."] | remove <name> | default <name>.');
    }

    case 'role': {
      // GH-351: each AI's primary roles, a friendlier view of the shared roles.* settings.
      const sub = (args[0] || 'list').toLowerCase();
      const r = rolesSettings(await hub().configWithShared());
      if (sub === 'list') {
        const kinds = agentKindsSettings(readConfig()).kinds;
        return emit({ primary: r.primary, whenBusy: r.whenBusy }, [
          ...RUNNER_ORDER.map((a) => `${a}: ${(r.primary[a] || []).join(', ') || '(no primary role)'}   (may take: ${(kinds[a] || []).join(', ')})`),
          '',
          `When the first choice is only busy: ${r.whenBusy === 'wait' ? 'wait for it' : 'give the step to the next AI'} (roles.whenBusy)`,
          'Roles are preferences: an AI out of usage, near its reserve, or not allowed the kind of job (agents.<ai>.kinds, on each computer) is passed over.',
          'Fixed: a different company\'s AI reviews all code; only the person merges and approves deploys.',
          `Change: hub role set <ai> <steps>   (steps: ${ROLE_STEPS.join(', ')}; "none" for no primary role; hub config help roles.primary)`,
        ].join('\n'));
      }
      if (sub === 'set') {
        const agent = needArg(args[1], 'hub role set antigravity plan,spec,design').toLowerCase();
        if (!RUNNER_ORDER.includes(agent)) throw new HubError(`"${args[1]}" isn't an AI the hub runs (${RUNNER_ORDER.join(', ')}).`);
        const steps = parseRoleSteps(needArg(args.slice(2).join(','), `hub role set ${agent} plan,spec`));
        const section = (await hub().configWithShared())?.roles?.primary;
        const saved = section && typeof section === 'object' && !Array.isArray(section) ? section : {};
        return run(['config', 'set', 'roles.primary', JSON.stringify({ ...saved, [agent]: steps }),
          ...(values.agent ? ['--agent', values.agent] : []), ...(values['asked-by'] ? ['--asked-by', values['asked-by']] : []), ...(values.note ? ['--note', values.note] : []), ...(values.json ? ['--json'] : [])], ctx);
      }
      throw new HubError('Use hub role list, or hub role set <ai> <steps>.');
    }

    case 'model': {
      // GH-352: the model and effort each AI uses for hub jobs, a friendlier view of the shared models.* settings.
      const sub = (args[0] || 'list').toLowerCase();
      const config = await hub().configWithShared();
      const m = modelsSettings(config);
      const passOn = [...(values.agent ? ['--agent', values.agent] : []), ...(values['asked-by'] ? ['--asked-by', values['asked-by']] : []), ...(values.note ? ['--note', values.note] : []), ...(values.json ? ['--json'] : [])];
      if (sub === 'list') {
        return emit({ perAi: m.perAi, whenLimited: m.whenLimited }, [
          ...RUNNER_ORDER.map((a) => `${a}: ${formatModel(a, config)}`),
          '',
          `When the first-choice AI is out of usage: ${m.whenLimited === 'wait' ? 'wait until its usage resets' : 'give the step to the next AI'} (models.whenLimited)`,
          'Each AI uses only its own company\'s models that its plan includes; bigger models and higher effort use the plan up faster. hub doctor checks each choice against the tool\'s own model list.',
          `Change: hub model set <ai> <model|default> [--effort <level>|default] [--step <step>]   (steps: ${ROLE_STEPS.join(', ')}; hub config help models.perAi)`,
          'Antigravity\'s plan also has a Claude allowance: hub model set antigravity <claude model|default> --when-out uses it while its Gemini allowance is used up (that work is reviewed as Anthropic\'s).',
        ].join('\n'));
      }
      if (sub === 'set') {
        const agent = needArg(args[1], 'hub model set claude opus --step review').toLowerCase();
        if (!RUNNER_ORDER.includes(agent)) throw new HubError(`"${args[1]}" isn't an AI the hub runs (${RUNNER_ORDER.join(', ')}).`);
        const model = args[2];
        const entry = structuredClone(m.perAi[agent] || {});
        if (values['when-out']) {
          // The model for when the AI's first allowance is used up (Antigravity: one of its plan's Claude models).
          if (!model) throw new HubError(`Give the model: hub model set ${agent} <model|default> --when-out.`);
          if (values.step || values.effort) throw new HubError('--when-out is one model for all of the AI\'s jobs; its name carries its effort level (e.g. claude-opus-5-5-high), so it takes no --step or --effort.');
          if (model.toLowerCase() === 'default') delete entry.whenOut; else entry.whenOut = model;
          const perAi = { ...m.perAi, [agent]: entry };
          if (!Object.keys(entry).length) delete perAi[agent];
          return run(['config', 'set', 'models.perAi', JSON.stringify(perAi), ...passOn], ctx);
        }
        if (!model && !values.effort) throw new HubError(`Give a model, an effort, or both: hub model set ${agent} <model|default> [--effort ${EFFORTS[agent].join('|')}|default] [--step <step>].`);
        const step = values.step ? roleStep(values.step) : null;
        const target = step ? { ...(entry.steps?.[step] || {}) } : entry;
        if (model) { if (model.toLowerCase() === 'default') delete target.model; else target.model = model; }
        if (values.effort) { if (values.effort.toLowerCase() === 'default') delete target.effort; else target.effort = values.effort; }
        if (step) {
          entry.steps = { ...(entry.steps || {}), [step]: target };
          if (!Object.keys(target).length) delete entry.steps[step];
          if (!Object.keys(entry.steps).length) delete entry.steps;
        }
        const perAi = { ...m.perAi, [agent]: entry };
        if (!Object.keys(entry).length) delete perAi[agent];
        return run(['config', 'set', 'models.perAi', JSON.stringify(perAi), ...passOn], ctx);
      }
      throw new HubError('Use hub model list, or hub model set <ai> <model|default> [--effort <level>] [--step <step>].');
    }

    case 'report': {
      // GH-353: how each workflow did in a month, from task history. Uses no AI.
      const sub = (args[0] || 'workflows').toLowerCase();
      if (sub !== 'workflows') throw new HubError('Use hub report workflows [--month YYYY-MM] [--project <name>].');
      const month = values.month ? parseMonth(values.month) : previousMonth(now);
      const report = await buildWorkflowReport(hub(), { month, project: values.project ? String(values.project).trim().toLowerCase() : null });
      return emit(report, formatWorkflowReport(report));
    }

    case 'doctor': {
      const pingHub = async () => {
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('ETIMEDOUT')), 25000).unref());
        await Promise.race([hub().ping(), timeout]);
      };
      const checks = await runDoctor({
        pingHub, cwd, project: project(),
        invalidAgentOrder: async () => (await withTimeout(hub().agentOrder(), 25000)).filter((agent) => !Object.hasOwn(RUNNERS, agent)),
        modelConfig: () => withTimeout(hub().configWithShared(), 25000),
      });
      // GH-392: a recorded project folder that's gone.
      for (const [p, dir] of missingProjectFolders((readConfig() || {}).projectFolders || {})) {
        checks.push({ group: 'Project folders', status: 'fix', label: p, detail: `${dir} doesn't exist`,
          fix: `if it moved:  hub project move ${p} <folder>   if it's gone for good:  hub project forget ${p}` });
      }
      const heartbeat = readHeartbeat(clock());
      checks.push({ group: 'Background work', label: 'Hub heartbeat',
        status: !heartbeat ? 'info' : heartbeat.stale || !heartbeat.ok ? 'fix' : 'ok',
        detail: formatHeartbeat(heartbeat) });
      // AH-0232: person-only commands check that they aren't inside an AI's hub job.
      try {
        const person = personSettings(readConfig());
        checks.push(person.checkProcesses
          ? { group: 'Jobs', status: 'ok', label: 'Person-only commands', detail: 'also refused inside an AI\'s hub job or a sandbox (person.checkProcesses)' }
          : { group: 'Jobs', status: 'fix', label: 'person.checkProcesses', detail: 'off, so an AI that unsets HUB_AGENT can use person-only commands (hub run <id>, task approve, review-reset, raising maxParallel)', fix: 'set person.checkProcesses to true in ~/.agent-hub/config.json, unless hub runs in a container on purpose' });
      } catch (e) {
        checks.push({ group: 'Jobs', status: 'fix', label: 'person.checkProcesses', detail: e.message, fix: 'set it to true or false' });
      }
      // AH-0241: separate OS user for AI jobs.
      try {
        const runAs = runAsSetting(readConfig());
        const { operatorUid } = personSettings(readConfig());
        const runAsWhy = runAs ? runAsBlock(readConfig()) : null;
        if (runAsWhy) checks.push({ group: 'Jobs', status: 'fix', label: 'jobs.runAs', detail: runAsWhy, fix: 'finish the AH-0241 setup (docs/plans/AH-0241-separate-ai-user.md), or remove jobs.runAs from ~/.agent-hub/config.json to run jobs as this user' });
        else if (runAs) checks.push({ group: 'Jobs', status: 'ok', label: 'AI jobs run as', detail: `${runAs}, through ${JOB_WRAPPER} (jobs.runAs)` });
        else checks.push({ group: 'Jobs', status: 'info', label: 'AI jobs run as', detail: 'this user (jobs.runAs not set). AH-0241 will move them to a separate user.' });
        const sock = brokerSocketSetting(readConfig());
        if (sock) checks.push({ group: 'Jobs', status: 'info', label: 'Job broker', detail: `jobs.brokerSocket ${sock} (hub broker serves it)` });
        const uid = process.getuid?.();
        if (operatorUid !== null) {
          checks.push(uid === operatorUid
            ? { group: 'Jobs', status: 'ok', label: 'person.operatorUid', detail: `${operatorUid}: person-only commands also require this user ID` }
            : { group: 'Jobs', status: 'info', label: 'person.operatorUid', detail: `${operatorUid}, but this is user ID ${uid}, so person-only commands are refused here` });
        }
      } catch (e) {
        checks.push({ group: 'Jobs', status: 'fix', label: 'jobs.runAs / brokerSocket / person.operatorUid', detail: e.message, fix: 'correct the value in ~/.agent-hub/config.json' });
      }
      // AH-0266: each AI's sign-in as the AI account, checked the way jobs start (through the wrapper):
      // as jobs.runAs once it's set, or (before the switch) as the account install.sh --server set up.
      try {
        const runAs = runAsSetting(readConfig());
        const user = runAs || (ctx.serverAiUser || serverAiUser)();
        if (user && !(runAs && runAsBlock(readConfig()))) {
          const rows = await (ctx.signInStatus || signInStatus)({ user });
          checks.push(...serverSignInChecks(rows, user, { switched: Boolean(runAs) }));
        }
      } catch (e) {
        checks.push({ group: 'Server', status: 'fix', label: 'AI sign-ins as the AI account', detail: `couldn't check: ${e.message}`, fix: 'run hub signin --user <AI account> to see why' });
      }
      const connected = checks.some((c) => c.group === 'Hub' && c.label === 'Database' && c.status === 'ok' && /^connected/.test(c.detail));
      const openTasks = connected ? withTimeout(hub().openTasks(), 25000) : Promise.resolve([]);
      // AH-0219: live jobs per AI on this computer.
      try {
        const config = readConfig();
        const settings = jobSettings(config);
        const scan = localJobSnapshot(ctx, config, await openTasks, now);
        checks.push(...jobDoctorChecks(scan, settings, { caps: parallelCapSettings(config).caps }));
      } catch (e) {
        checks.push({ group: 'Jobs', status: 'fix', label: 'Check', detail: `couldn't check live jobs: ${e.message}`, fix: 'fix the setting named above; until then hub starts no job' });
      }
      if (connected) {
        // Read each task's history once for both checks.
        const history = new Map();
        const events = (id) => {
          if (!history.has(id)) history.set(id, hub().taskEvents(id));
          return history.get(id);
        };
        const [paths, mentions, approvals] = await Promise.allSettled([
          openTasks.then((tasks) => withTimeout(localPathReport(tasks, events, localPathSettings(readConfig())), 60000)),
          openTasks.then((tasks) => withTimeout(taskMentionCheck(tasks, events), 60000)),
          withTimeout(appApprovalChecks(hub()), 25000),
        ]);
        if (approvals.status === 'fulfilled') checks.push(...approvals.value);
        else checks.push({ group: 'GitHub', status: 'warn', label: 'AI approvals', detail: approvals.reason.message });
        if (paths.status === 'fulfilled') checks.push(...localPathChecks(paths.value));
        else checks.push({ group: 'Task files', status: 'fix', label: 'Check', detail: `couldn't check tasks for files on one computer: ${paths.reason.message}`, fix: 'fix the setting named above, or run hub doctor again' });
        if (mentions.status === 'rejected') checks.push({ group: 'Task notes', status: 'warn', label: 'GitHub @-mentions', detail: `couldn't check task notes: ${mentions.reason.message}` });
        else if (mentions.value) checks.push(mentions.value);
      }
      return emit(checks, formatDoctor(checks));
    }

    case 'update': {
      // hub is installed as a link to its own folder, so updating that folder updates hub.
      const before = hubVersion();
      if (!before.commit) {
        throw new HubError('This copy of hub was not installed from GitHub, so it cannot update itself. Run the Agent Hub installer again.');
      }
      const sh = (cmd, cmdArgs) => {
        const exe = process.platform === 'win32' && cmd === 'npm' ? 'npm.cmd' : cmd;
        const [file, fileArgs, extra] = launch(exe, cmdArgs);
        return execFileSync(file, fileArgs, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000, ...extra }).toString();
      };
      print('Checking GitHub for a newer hub...');
      // Differences that are only line endings are discarded; real changes are saved in git's stash.
      const clearChanges = () => {
        if (!sh('git', ['status', '--porcelain', '--untracked-files=no']).trim()) return;
        try {
          sh('git', ['diff', '--ignore-cr-at-eol', '--quiet']);
          sh('git', ['checkout', '--', '.']);
        } catch {
          sh('git', ['stash', 'push', '-q', '-m', `Changes saved by hub update, ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`]);
          print(`The hub folder had changes of its own; they're saved, not lost (see: git -C "${ROOT}" stash list).`);
        }
      };
      try {
        clearChanges();
        sh('git', ['pull', '--ff-only', '-q']);
        clearChanges();
      } catch (e) {
        const msg = `${e.stderr || ''}${e.message || ''}`;
        throw new HubError(
          /local changes|overwritten|diverg|not possible to fast-forward/i.test(msg)
            ? `The hub folder (${ROOT}) has changes of its own, so it can't be updated automatically. Run the Agent Hub installer again, or ask an AI to sort it out.`
            : `Couldn't download the update: ${firstLineOf(msg)}\nCheck your internet connection and try again.`
        );
      }
      try {
        sh('npm', ['install', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error']);
        clearChanges();
      } catch (e) {
        throw new HubError(`Downloaded the update, but installing its parts failed: ${firstLineOf(`${e.stderr || ''}${e.message || ''}`)}\nTry again, or run the Agent Hub installer.`);
      }
      // The new hub may come with updated rules for the AI tools.
      let rules = '';
      try {
        // Each AI tool's MCP step can take up to a minute (twice, if it's retried), so allow for all of them.
        const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'hub.js'), 'setup-agents'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15 * 60000 }).toString();
        rules = [/updated|added|created/.test(out) ? 'Refreshed the hub rules in your AI tools.' : '', ...setupProblems(out)].filter(Boolean).join('\n');
      } catch (e) {
        rules = ['Note: refreshing the hub rules failed; run  hub setup-agents  to try again.', ...setupProblems(e.stdout)].join('\n');
      }
      const after = JSON.parse(execFileSync(process.execPath, [path.join(ROOT, 'bin', 'hub.js'), 'version', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString());
      const lines = [
        after.commit === before.commit
          ? `hub is already up to date: ${after.text}`
          : `Updated: ${before.text.replace(/^hub /, '')}  ->  ${after.text.replace(/^hub /, '')}`,
      ];
      if (rules) lines.push(rules);
      if (after.commit !== before.commit) lines.push('Projects pick up new hub rules when you run  hub setup-project  in them again.');
      const sub = (args[0] || '').toLowerCase();
      const updateOnline = sub === 'all' || values.all;
      const onlineUrl = (readConfig() || {}).onlineUrl;
      if (!updateOnline && after.commit !== before.commit && onlineUrl) lines.push('Your online hub still runs the earlier version. Update it too:  hub online update   (or next time:  hub update all)');
      if (!updateOnline) return emit({ before, after }, lines.join('\n'));
      print(lines.join('\n'));
      if (!onlineUrl) return print('No online hub to update (set one up with  hub online setup).');
      print('', 'Updating the online hub...');
      // Run the freshly updated hub (this process is still the old one).
      try {
        execFileSync(process.execPath, [path.join(ROOT, 'bin', 'hub.js'), 'online', 'update'], { stdio: 'inherit', timeout: 1800000 });
      } catch {
        throw new HubError('Updating the online hub didn\'t work; the messages above say why. Try again with  hub online update');
      }
      return undefined;
    }

    case 'tools': {
      const sub = (args[0] || 'list').toLowerCase();
      const os = osKey();
      const after = `\nRun the installer to apply it:\n  ${installerCommand(os)}`;
      if (sub === 'list' || sub === 'ls') {
        const tools = toolList();
        const rows = tools.map((t) => {
          const installed = t.command ? (which(t.command) ? 'yes' : 'no') : '-';
          return { name: t.name, on: t.on, why: t.why, installed, description: t.description, custom: Boolean(t.custom) };
        });
        if (values.json) return emit(rows, '');
        const lines = [`Tools on this computer (${os === 'windows' ? 'Windows' : 'Linux'}): the installer installs and updates the ones marked "on".`, ''];
        lines.push(`  ${'ON?'.padEnd(5)}${'INSTALLED'.padEnd(11)}${'NAME'.padEnd(16)}DESCRIPTION`);
        for (const r of rows) {
          const tag = r.on ? 'on' : 'off';
          const note = r.why === 'on by default' ? '' : `  (${r.why})`;
          lines.push(`  ${tag.padEnd(5)}${r.installed.padEnd(11)}${r.name.padEnd(16)}${r.description}${note}`);
        }
        lines.push('', 'Change: hub tools on <name>   hub tools off <name>   hub tools add <name> ...   (see: hub help)');
        return print(lines.join('\n'));
      }
      if (sub === 'on' || sub === 'off') {
        const names = args.slice(1);
        if (!names.length) throw new HubError(`Which tool? e.g. hub tools ${sub} docker`);
        const done = sub === 'on' ? setOn(names) : setOff(names);
        return emit({ [sub]: done }, `${sub === 'on' ? 'On' : 'Off'}: ${done.join(', ')}. Saved for this computer.${after}`);
      }
      if (sub === 'add') {
        const name = needArg(args[1], 'hub tools add mytool --winget Vendor.MyTool --apt mytool --command mytool');
        const list = (v) => String(v || '').split(/[\s,]+/).filter(Boolean);
        const entry = { name: name.toLowerCase(), description: values.description, default: !values.off, command: values.command };
        const win = {};
        const lin = {};
        if (values.winget) win.winget = values.winget;
        if (values['script-windows']) win.script = values['script-windows'];
        if (values.apt) lin.apt = list(values.apt);
        if (values.dnf) lin.dnf = list(values.dnf);
        if (values['script-linux']) lin.script = values['script-linux'];
        if (values.npm) { win.npm = values.npm; lin.npm = values.npm; }
        if (values.uv) { win.uv = values.uv; lin.uv = values.uv; }
        if (Object.keys(win).length) entry.windows = win;
        if (Object.keys(lin).length) entry.linux = lin;
        const t = addTool(entry);
        const where = [t.windows && 'Windows', t.linux && 'Linux'].filter(Boolean).join(' and ');
        return emit(t, `Added "${t.name}" for ${where}${t.default ? '' : ' (off: turn it on with  hub tools on ' + t.name + ')'}.${t.default ? after : ''}`);
      }
      if (sub === 'remove' || sub === 'rm') {
        const n = removeTool(needArg(args[1], 'hub tools remove mytool'));
        return emit({ removed: n }, `Removed "${n}" from your tools. (Already-installed copies stay; uninstall them yourself if you want.)`);
      }
      throw new HubError(`Unknown: hub tools ${sub}. Use: hub tools, hub tools on/off <name>, hub tools add <name> ..., hub tools remove <name>`);
    }

    case 'setup-agents': {
      const results = [...setupAgents(), ...(ctx.registerMcp ? await ctx.registerMcp() : await registerMcp())];
      if (!ctx.registerMcp && results.some((r) => r.what.startsWith('OpenAI Codex: hub tools') && ['added', 'updated', 'unchanged'].includes(r.result))) results.push(finishCodexMcp());
      const label = { created: 'created', updated: 'updated', added: 'added', unchanged: 'already set', 'not installed': 'skipped (not installed)' };
      const lines = results.map((r) =>
        r.result === 'manual'
          ? /hooks|Desktop/.test(r.what)
            ? `${r.what}: skipped, because ${r.file} isn't valid JSON. Fix that file, then run  hub setup-agents  again`
            : `${r.what}: please set  network_access = true  under [sandbox_workspace_write] in ${r.file} yourself`
          : `${r.what}: ${label[r.result] || r.result}  (${r.file})`
      );
      const zip = results.find((r) => r.upload);
      if (zip) {
        lines.push('', 'Claude Desktop: restart it to load the hub tools. To add the agent-hub skill there, once (and again after it changes):',
          '  Claude Desktop > Customize > Skills > Upload a skill, and choose:', `  ${zip.file}`);
      }
      // Best effort: the knowledge-base entry for each AI tool (needs the database).
      try {
        const added = await addAgentProfiles(hub());
        const changed = added.filter((r) => r.result !== 'unchanged').length;
        lines.push(`Knowledge base: an entry for each AI tool ${changed ? `(${changed} added or updated)` : '(already up to date)'}  (hub search "AI agent")`);
      } catch {
        lines.push("Knowledge base: couldn't reach the database, so the AI tool entries weren't added (run  hub kb agents  later)");
      }
      lines.push('', 'Every AI tool now knows about the hub in every folder. Restart any that are open.');
      return emit(results, lines.join('\n'));
    }

    case 'init': {
      const notes = [];
      if (values.key) {
        // Key file (for Google accounts that allow downloading keys)
        const target = defaultKeyPath();
        const src = expandHome(values.key, cwd);
        readKey(src); // validates before copying
        fs.mkdirSync(hubDir(), { recursive: true, mode: 0o700 });
        fs.copyFileSync(src, target);
        try {
          fs.chmodSync(target, 0o600);
        } catch {
          // Windows: permissions are handled differently
        }
        // Only the sign-in changes: every other setting on this computer is kept (the installer runs this on every update).
        const { projectId: _oldProject, ...kept } = readConfig() || {};
        writeConfig({ ...kept, auth: 'key' });
        notes.push(`Key saved to ${target}. You can delete the downloaded copy.`);
      } else if (args[0]) {
        // Your own Google sign-in (no key file)
        const projectId = String(args[0]).trim();
        if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId)) {
          throw new HubError(
            `"${projectId}" doesn't look like a Firebase project ID. It's shown in the Firebase console ` +
              'under Project settings (lowercase, e.g. agent-hub-rsc).'
          );
        }
        if (!process.env.FIRESTORE_EMULATOR_HOST) checkGoogleLogin(projectId);
        writeConfig({ ...(readConfig() || {}), auth: 'google-login', projectId });
        notes.push('Signed in with your Google account (no key file needed).');
      }
      const plan = connectionPlan();
      if (plan.mode === 'key' && !values.key) notes.push(`Using key at ${plan.keyFile}.`);
      if (plan.mode === 'google-login' && !args[0]) notes.push('Using your Google sign-in.');
      await hub().ping();
      const projectId = plan.mode === 'emulator' ? '(local emulator)' : plan.projectId;
      const lines = [
        `Connected to the database in Firebase project "${projectId}".`,
        ...notes,
        '',
        'Next: in each project folder, run  hub setup-project',
      ];
      return emit({ ok: true, projectId, mode: plan.mode }, lines.join('\n'));
    }

    case 'start': {
      const agent = requireAgent(values);
      const ghLines = [];
      if (!githubMode) {
        try {
          const p = await hub().getProject(project());
          if (p?.github?.repo) {
            const sm = await syncProject(hub(), gh(), project(), { autoApprove: readConfig()?.github?.trustedAssociations });
            const bits = [sm.imported.length && `${sm.imported.length} new issue(s) added as tasks`, sm.closed.length && `closed on GitHub: ${sm.closed.join(', ')}`,
              sm.reopened.length && `reopened on GitHub: ${sm.reopened.join(', ')}`, sm.comments && `${sm.comments} comment(s) added to task history`].filter(Boolean);
            if (bits.length) ghLines.push(`GitHub (${sm.repo}): ${bits.join('; ')}`);
            for (const w of sm.warnings) ghLines.push(`Note: GitHub not updated for ${w}`);
          }
        } catch (e) {
          ghLines.push(`Note: couldn't check GitHub issues this time (${e.message}). Carry on; run  hub github sync  later.`);
        }
      }
      const r = await hub().start({ agent, project: project() });
      const lines = [fmtStatus(r, now), ''];
      const you = await forYou(hub(), project(), now, { person: false });
      if (you.lines.length) lines.push(...you.lines, '');
      if (ghLines.length) lines.push(...ghLines, '');
      const mem = fmtMemory(r.memory);
      if (mem) lines.push(mem, '');
      // AH-0191: the setting is the one place that decides which work an AI does; show it when limited.
      const myKinds = agentKindsSettings(readConfig()).kinds[r.agent];
      if (myKinds && myKinds.length < JOB_KINDS.length) {
        lines.push(`The hub gives ${r.agent} only ${myKinds.length ? myKinds.join(' and ') : 'no'} work here (agents.${r.agent}.kinds). Given anything else, hand it off: hub handoff --agent ${r.agent} --summary "..." --next "..." (say why).`, '');
      }
      if (r.task) {
        const t = r.task;
        lines.push('='.repeat(60));
        lines.push(
          r.task.resumed
            ? `You (${r.agent}) are continuing your task:`
            : r.task.tookOverFrom
              ? `You (${r.agent}) are taking over this task from ${t.tookOverFrom} (${t.fromOut ? 'it ran out of usage' : 'it looked abandoned'}):`
              : `Your task (${r.agent}):`
        );
        lines.push(`  ${t.id}  ${t.title}`);
        lines.push(`  Phase: ${t.phase}   Your role: ${t.claimedRole}`);
        if (t.details) lines.push(indent(t.details));
        if (t.review) {
          lines.push('', `You are reviewing the ${t.review.phase} work, done by ${t.review.author}${t.review.note ? ` ("${t.review.note}")` : ''}. Check it; don't redo it.`);
          lines.push(`Then:  hub task review ${t.id} pass|changes|fail --agent ${r.agent} --note "what must change"`);
          lines.push(`(pass moves it on to ${t.review.next}; changes or fail send it back to ${t.review.author}.)`);
        } else if (t.lastReview && t.lastReview.verdict !== 'pass' && t.lastReview.phase === t.phase) {
          lines.push('', `Review by ${t.lastReview.by}: ${t.lastReview.verdict === 'fail' ? 'FAIL, redo this and ask for another review' : 'PASS WITH CHANGES, make these changes, then move on'}:`);
          lines.push(indent(t.lastReview.note));
        }
        if (t.lastHandoff) {
          lines.push('', `Where it was left (${t.lastHandoff.agent}, ${relTime(t.lastHandoff.at, now)}):`);
          lines.push(`  Did:  ${t.lastHandoff.summary}`);
          if (t.lastHandoff.next) lines.push(`  Next: ${t.lastHandoff.next}`);
        }
        if (t.phase === 'review' && !t.review) lines.push('', `You are reviewing the dev work. When done:  hub task review ${t.id} pass|changes|fail --agent ${r.agent} --note "..." [--then <phase>]`);
        if (!t.review) lines.push('', `When this phase is finished: hub task phase ${t.id} <next phase> --agent ${r.agent} --note "..."`);
        lines.push(`When the whole task is finished: hub done ${t.id} --agent ${r.agent} --summary "..."`);
        lines.push(`If you must stop first: hub handoff --agent ${r.agent} --summary "..." --next "..."`);
      } else {
        lines.push(`No open tasks in "${r.project}". Ask the user what to work on (and add it with hub task new), then continue.`);
      }
      return emitRecalled(r, lines.join('\n'));
    }

    case 'status': {
      const s = await hub().status(project());
      // A person's own look (not an AI's, not through MCP, not a job the hub started) moves "since you last looked".
      const person = !values.agent && !process.env.HUB_AGENT && !ctx.viaMcp;
      const you = await forYou(hub(), project(), now, { person });
      const heartbeat = readHeartbeat(clock());
      const config = readConfig();
      const parallelCaps = parallelCapSettings(config);
      const maxJobs = Number(config?.maxJobs) || DEFAULT_MAX_JOBS;
      const usageBlocks = {};
      if (process.env.HUB_CLOUD !== '1' && usesUsage(config?.routing)) {
        const rows = await readAllUsage({ now, clock, config, readers: ctx.usageReaders });
        const usage = routingUsage(rows, clock(), config);
        for (const agent of usage.keys()) {
          const reason = usageBlock(agent, config.routing, usage);
          if (reason) usageBlocks[agent] = reason;
        }
      }
      const localAvailability = await runnerAvailability(s.agents, config, ctx.runnerOptions);
      const agents = s.agents.map((a) => withRunnerAvailability(a, localAvailability));
      const seen = new Set(agents.map((a) => a.name));
      const localBlocks = Object.entries(localAvailability)
        .filter(([agent, row]) => !seen.has(agent) && row.reason && row.reason !== 'not installed');
      const blocked = Object.entries(usageBlocks);
      const reviewBlocks = agents.filter((agent) => agent.reviewBreaker?.open)
        .map((agent) => reviewBreakerReason(agent.name, agent.reviewBreaker));
      const outages = await readOutages(hub());
      // AH-0219: the jobs holding each AI on this computer (not on the online hub, which runs none).
      let jobs = null;
      let jobLines = [];
      if (process.env.HUB_CLOUD !== '1') {
        try {
          const h = hub();
          const tasks = await h.openTasks();
          const isLive = (run) => h.liveRun(run, now);
          jobs = localJobSnapshot(ctx, config, tasks, now);
          jobLines = jobStatusLines(jobs, tasks, { computer: os.hostname(), now, isLive, caps: parallelCaps.caps,
            maxJobs });
          const { countsByAgent, activeTasks: _activeTasks, ...status } = jobs;
          jobs = { ...status, countsByAgent: Object.fromEntries(countsByAgent), maxJobs };
        } catch (e) {
          jobLines = ['', 'Jobs on this computer', `  couldn't check: ${e.message}`];
        }
      }
      return emit({ ...s, agents, forYou: you.data, heartbeat, usageBlocks, localAvailability, reviewBlocks, jobs, parallelCaps, outages: outages.list }, [
        ...outageLines(outages, now),
        fmtStatus({ ...s, agents }, now),
        formatHeartbeat(heartbeat),
        ...jobLines,
        ...parallelCaps.errors.map((warning) => `Warning: ${warning}`),
        ...(localBlocks.length ? ['', 'Local runner restrictions', ...localBlocks.map(([agent, row]) => `  ${agent}: ${row.reason}`)] : []),
        ...(blocked.length ? ['', 'Usage pauses', ...blocked.map(([agent, reason]) => `  ${agent} — ${reason}`)] : []),
        ...reviewBlocks,
        ...(you.lines.length ? ['', ...you.lines] : []),
      ].join('\n'));
    }

    case 'project': {
      const sub = (args[0] || '').toLowerCase();
      if (!sub) {
        const folders = (readConfig() || {}).projectFolders || {};
        const names = Object.keys(folders).sort();
        const missing = new Set(missingProjectFolders(folders).map(([n]) => n));
        return emit({ projectFolders: folders, missing: [...missing] }, names.length
          ? [
            'Project folders on this computer:',
            ...names.map((n) => `  ${n}  ${folders[n]}${missing.has(n) ? '  (folder missing)' : ''}`),
            'Move one:  hub project move <project> <new folder>',
            ...(missing.size ? ['Forget one whose folder is gone for good:  hub project forget <project>'] : []),
          ].join('\n')
          : 'No project folders recorded on this computer yet. Run any hub command inside a project\'s folder to record it.');
      }
      if (sub === 'forget') {
        if (args.length !== 2) throw new HubError('Use: hub project forget <project>');
        refuseInsideJob('hub project forget', ctx);
        const r = await forgetProjectFolder(args[1], { lock: () => dispatchLock(hub(), os.hostname(), Date.now() + 5000) });
        return emit(r, [
          `Forgot project "${r.project}" on this computer (it was at ${r.folder}). Its tasks and notes in the hub are unchanged.`,
          r.folderExists ? `The folder ${r.folder} is still there; the hub just no longer uses it here. Running a hub command inside it records it again.` : null,
        ].filter(Boolean).join('\n'));
      }
      if (sub !== 'move' || args.length !== 3) throw new HubError('Use: hub project (list folders), hub project move <project> <new folder>, or hub project forget <project>');
      refuseInsideJob('hub project move', ctx);
      const r = await moveProjectFolder(args[1], args[2], { lock: () => dispatchLock(hub(), os.hostname(), Date.now() + 5000) });
      return emit(r, `Moved project "${r.project}" from ${r.from} to ${r.to}. The hub now uses the new folder on this computer.`);
    }

    case 'loop': {
      const p = project();
      const sub = (args[0] || '').toLowerCase();
      if (!sub || sub === 'status') {
        const pr = await hub().getProject(p);
        const on = Boolean(pr?.loop);
        const paused = Boolean((readConfig() || {}).paused);
        return emit({ project: p, loop: on, paused },
          `Automated loop for "${p}" is ${on ? 'ON: after each change, the hub starts the next AI job (review, rework, next phase)' : 'OFF: the hub does not start background AI jobs for this project'}.` +
          (on && paused ? '\nNote: the loop is paused on this computer (restart with  hub resume).' : '') +
          '\nChange:  hub loop on|off');
      }
      if (sub !== 'on' && sub !== 'off') throw new HubError(`Unknown: hub loop ${args[0]}. Use: hub loop on|off`);
      const on = await hub().setLoop(p, sub === 'on');
      const paused = Boolean((readConfig() || {}).paused);
      return emit({ project: p, loop: on }, on
        ? `Automated loop ON for "${p}": after each change, the hub starts the next AI job.${paused ? '\nNote: the loop is paused on this computer (restart with  hub resume).' : ''}`
        : `Automated loop OFF for "${p}": no new automated jobs will start for this project (running jobs finish).`);
    }

    case 'tick':
    case 'daemon': {
      const sub = args[0] || 'status';
      if (cmd === 'daemon' && sub === 'setup') return print(SCHEDULER_INSTRUCTIONS);
      if (process.env.HUB_CLOUD === '1' || ctx.viaMcp) {
        throw new HubError('Run hub tick and hub daemon locally from the command line.');
      }
      const interval = Number(values.interval ?? DEFAULT_INTERVAL);
      if (!Number.isSafeInteger(interval) || interval < 1) throw new HubError('--interval must be a positive whole number of seconds.');
      const pass = async () => {
        const projects = cmd === 'tick' || values.project || process.env.HUB_PROJECT ? [project()] : [];
        const result = await tick({ getHub: hub, getGitHub: gh, projects, now: clock, interval,
          github: !githubMode, env: githubDispatchEnv(githubMode), allowDispatch: ctx.dispatch !== false, liveViews: cmd === 'daemon' });
        return emit(result, [
          `Tick finished. Synced ${result.synced.length} project(s), reaped ${result.reaped.length} run(s), started ${result.started.length} job(s).`,
          ...(result.paused ? ['Dispatch is paused on this computer.'] : []),
          ...result.started.map((job) => `Started ${job.agent} on ${job.task} (${job.kind}). Log: ${job.log}`),
          ...result.notes.map((note) => `Note: ${note}`),
          formatHeartbeat(result.heartbeat),
        ].join('\n'));
      };
      if (cmd === 'tick') return pass();
      if (sub === 'run') return runDaemon(interval, pass);
      let daemon;
      if (sub === 'start') {
        // Capture the launch folder before detaching so it is included in the daemon's passes.
        try { rememberFolder(values, cwd); } catch { /* remembering the folder is best effort */ }
        const flags = ['--interval', String(interval)];
        if (values.project || process.env.HUB_PROJECT) flags.push('--project', project());
        if (githubMode === 'off') flags.push('--no-github');
        daemon = await startDaemon(flags);
      } else if (sub === 'stop') {
        daemon = stopDaemon();
      } else if (sub === 'status') {
        daemon = readDaemon();
      } else {
        throw new HubError('Use hub daemon start|stop|status|setup.');
      }
      const heartbeat = readHeartbeat(clock());
      const state = !daemon.running ? 'Daemon is stopped.' : daemon.stopping
        ? 'Daemon is stopping after the current pass.'
        : `Daemon is running (PID ${daemon.pid}, every ${daemon.interval} seconds).`;
      const { token, ...status } = daemon;
      return emit({ ...status, heartbeat }, [state, formatHeartbeat(heartbeat), ...(status.log ? [`Log: ${status.log}`] : [])].join('\n'));
    }

    case 'review-reset': {
      requireInteractivePerson(ctx, values, 'hub review-reset <ai>');
      refuseInsideJob('hub review-reset', ctx);
      const agent = needArg(args[0], 'hub review-reset <ai>').toLowerCase();
      if (!Object.hasOwn(RUNNERS, agent)) throw new HubError(`Unknown AI "${agent}".`);
      await hub().resetReviewBreaker(agent);
      return emit({ agent, reset: true }, `Cleared the review failure breaker for ${agent}.`);
    }

    case 'run': {
      if (args[0]) {
        // AH-0218: start one named task now, even with the loop off. Every other check still applies,
        // and nothing else starts. The loop switch is a person's, so AIs need run.agentsMayStartOne.
        const id = args[0];
        const settings = runSettings(readConfig());
        if ((ctx.viaMcp || values.agent || process.env.HUB_AGENT) && !settings.agentsMayStartOne) {
          throw new HubError(`Only a person can start one task with hub run <id> (the loop switch is theirs). Ask them to run  hub run ${id}  (or set run.agentsMayStartOne to true in ~/.agent-hub/config.json).`);
        }
        if (!settings.agentsMayStartOne) refuseInsideJob('hub run <id>', ctx);
        const task = await hub().getTask(id);
        if (['done', 'cancelled'].includes(phaseOf(task))) throw new HubError(`${task.id} is closed (${phaseOf(task)}), so there's nothing to start.`);
        const r = ctx.dispatch === false
          ? { started: [], notes: ['Starting AI jobs is switched off here (HUB_NO_DISPATCH).'] }
          : await (ctx.dispatchJob || dispatch)(hub(), { now, env: githubDispatchEnv(githubMode), only: task.id });
        if (r.paused) r.notes.push(`The loop is paused on this computer${(readConfig() || {}).pausedReason ? ` (${readConfig().pausedReason})` : ''}. Restart it with  hub resume`);
        let why = null;
        if (!r.started.length) {
          const queue = await explainQueue(hub(), { project: task.project, allowTask: task.id, now, ...ctx.runnerOptions });
          why = queue.find((q) => q.id === task.id)?.why || (r.notes.length ? null : 'nothing to start for it right now (hub status lists live jobs)');
        }
        const lines = [
          ...r.started.map((j) => `Started ${j.agent} on ${j.task} (${j.kind}) — ${j.reason}; log: ${j.log}`),
          ...(r.started.length ? [] : [`${task.id} didn't start${why ? `: ${why}` : ''}.`]),
          ...r.notes.map((n) => `Note: ${n}`),
        ];
        return emit({ ...r, task: { id: task.id, why } }, lines.join('\n'));
      }
      // Start the next AI jobs now, and say why the others are waiting.
      const r = ctx.dispatch === false ? { started: [], notes: ['Starting AI jobs is switched off here (HUB_NO_DISPATCH).'] } : await (ctx.dispatchJob || dispatch)(hub(), { now, env: githubDispatchEnv(githubMode) });
      if (r.paused) r.notes.push(`The loop is paused on this computer${(readConfig() || {}).pausedReason ? ` (${readConfig().pausedReason})` : ''}. Restart it with  hub resume`);
      const p = values.all ? null : project();
      if (p) {
        const pr = await hub().getProject(p);
        if (!pr?.loop) r.notes.push(`The automated loop is off for "${p}". Turn it on:  hub loop on`);
      }
      const [queue, breakers, outages] = await Promise.all([
        explainQueue(hub(), { project: p, now, ...ctx.runnerOptions }),
        hub().reviewBreakers?.(),
        readOutages(hub()),
      ]);
      const reviewBlocks = [...(breakers || [])].map(([agent, breaker]) => reviewBreakerReason(agent, breaker));
      const lines = [
        ...(r.started.length ? r.started.map((j) => `Started ${j.agent} on ${j.task} (${j.kind}) — ${j.reason}; log: ${j.log}`) : ['Nothing new to start.']),
        ...r.notes.map((n) => `Note: ${n}`),
        ...reviewBlocks,
      ];
      const waiting = queue.filter((q) => q.why && q.why !== 'closed');
      if (waiting.length) lines.push('', 'Waiting:', ...waiting.map((q) => `  ${q.id}  ${q.title}: ${q.why}`));
      const blocked = outageLines(outages, now);
      if (blocked.length) lines.push('', ...blocked);
      return emit({ ...r, queue, reviewBlocks }, lines.join('\n'));
    }

    case 'pause':
    case 'resume': {
      // Stop (or restart) the automated loop on this computer. Jobs already running finish.
      const config = readConfig() || {};
      const paused = cmd === 'pause';
      writeConfig({ ...config, paused, ...(paused ? { pausedReason: args.join(' ') || values.note || '' } : { pausedReason: null }) });
      return emit({ paused }, paused
        ? 'The automated loop is paused on this computer: no new AI jobs start. Jobs already running finish. Restart it with  hub resume'
        : 'The automated loop is running again on this computer. It starts the next jobs after the next hub command (or now: hub run).');
    }

    case 'deployed': {
      // Record that a task's work went live (the deploy phase): shown to the user as "deployed since you last looked".
      const agent = requireAgent(values);
      const id = needArg(args[0], 'hub deployed AH-0042 "online hub revision 00009"');
      const entry = await hub().deployed({ taskId: id, agent, what: args.slice(1).join(' ') });
      return emitTask(entry, `Recorded: ${entry.what} went live (${entry.task}).`, entry.task);
    }

    case 'ask': {
      // Send a job to another AI: a task for it, started right away if it's on this computer.
      const aliases = { agy: 'antigravity', gemini: 'antigravity', 'claude-code': 'claude', 'grokbot': 'grok-bot', openai: 'codex' };
      const raw = normalizeName(needArg(args[0], 'hub ask muse "create a web page"'), 'AI name');
      const target = aliases[raw] || raw;
      const job = needArg(args.slice(1).join(' ').trim(), `hub ask ${target} "what to do"`);
      const from = values.agent || process.env.HUB_AGENT || 'user';
      const immediate = !values['no-run'] && Object.hasOwn(RUNNERS, target);
      // Triage and research are planning work; anything else starts in dev, as before.
      const asked = { title: job, kind: values.kind };
      const phase = values.phase || (['triage', 'research'].includes(taskKind(asked)) ? 'planning' : 'dev');
      // AH-0191: a job of a kind the AI's agents.<ai>.kinds leaves out is refused, not queued for it.
      const refused = taskKindRefusal(target, { ...asked, phase }, 'work', readConfig());
      if (refused) {
        throw new HubError(`${refused}. Ask another AI, or the person can change what ${target} takes: hub config set agents.${target}.kinds <kinds> (in a terminal).`);
      }
      const t = await hub().addTask({
        title: job, details: values.details, project: project(), priority: values.priority ?? 2,
        kind: values.kind ?? (phase === 'planning' && ['triage', 'research'].includes(taskKind(asked)) ? taskKind(asked) : undefined),
        agent: from, role: 'requester', phase, assignee: target, askedBy: from, askRun: immediate,
      });
      state.handledDispatch = true;
      const warnings = [...(t.guardNotes || []), ...(t.localPathWarnings || []), ...await toGitHub(t.id)];
      const lines = [`${t.id} is for ${target}: ${job}`];
      const availability = immediate
        ? await localRunnerAvailability(target, { config: readConfig(), ...ctx.runnerOptions })
        : null;
      let result;
      const reasons = new Map();
      if (ctx.dispatch) {
        try { rememberFolder(values, cwd); } catch { /* folder registration is best effort */ }
        if (!values['no-run']) result = await dispatchAfterCommand(ctx, githubMode, now, reasons);
      }
      const started = result?.started.find(({ task }) => task === t.id);
      let launch;
      if (!immediate) {
        launch = { status: 'task-only', reason: values['no-run'] ? 'immediate dispatch was not requested' : 'the target has no runnable CLI' };
        lines.push(`${target} gets this task first the next time you open it in this project and say "start".`);
      } else if (started) {
        launch = { status: 'started', reason: started.reason, agent: started.agent };
        lines.push(`Follow it: hub task show ${t.id}`);
      } else {
        const reason = reasons.get(t.id) || (result?.paused ? 'the loop is paused on this computer'
          : result?.notes.find((note) => note.includes('dispatch is in progress'))
            || availability?.reason || (!ctx.dispatch ? 'automatic dispatch is disabled here' : 'waiting for an eligible local runner'));
        launch = { status: 'queued', reason, agent: target };
        lines.push(`Queued: ${reason}.`);
      }
      if (result) lines.push(...dispatchLines(result));
      lines.push(...warnings.map((warning) => `Note: ${warning}`));
      const data = { ...t, ...(availability && { localAvailability: availability }), launch };
      emit(data, lines.join('\n'));
      return data;
    }

    case 'add': {
      const title = needArg(args.join(' '), 'hub add "Write the login page" --details "..."');
      const t = await hub().addTask({
        title,
        details: values.details,
        project: project(),
        priority: values.priority ?? 2, kind: values.kind,
        agent: values.agent || process.env.HUB_AGENT || 'user',
        role: values.role,
        phase: values.phase,
        size: values.size,
        labels: list(values.labels),
        cloudBuild: values['cloud-build'] || undefined,
        builder: values.builder,
        followUpOf: values['follow-up-of'],
        workflow: values.workflow,
        skip: list(values.skip),
        skipWhy: values['skip-why'],
        goesLive: values['no-goes-live'] ? false : values['goes-live'] ? true : null,
      });
      const lines = [`Added ${t.id} to ${t.project} (phase: ${t.phase}): ${t.title}`];
      if (t.workflow) lines.push(`Workflow: ${t.workflow} (${t.workflowBy}): ${(effectiveSteps(t) || []).map(stepLabel).join(' -> ')}`);
      for (const w of t.workflowWarnings || []) lines.push(`Note: ${w}`);
      return emitTask(t, lines.join('\n'), t.id);
    }

    case 'task': {
      const sub = (args[0] || 'board').toLowerCase();
      const rest = args.slice(1);
      if (sub === 'new' || sub === 'add') {
        // same as "hub add": drop the words "task" and "new" (only those two) and run it
        const rest2 = [...argv];
        const i = rest2.indexOf('task');
        rest2.splice(i, 1);
        rest2.splice(rest2.indexOf(args[0], i), 1);
        return run(['add', ...rest2], ctx);
      }
      if (sub === 'show') {
        const { t, text } = await showTask(hub(), needArg(rest[0], 'hub task show AH-0042'), now);
        return emitRecalled(t, text);
      }
      if (sub === 'approve') {
        if (ctx.viaMcp || values.agent || process.env.HUB_AGENT) {
          throw new HubError('Only a person can approve a task. Run  hub task approve <id>  yourself (without --agent or HUB_AGENT).');
        }
        refuseInsideJob('hub task approve', ctx);
        const id = needArg(rest[0], 'hub task approve AH-0042 [deploy]');
        const isDeploy = (rest[1] || '').toLowerCase() === 'deploy';
        const note = values.note ?? rest.slice(isDeploy ? 2 : 1).join(' ');
        const input = ctx.stdin ?? process.stdin;
        const output = ctx.stderr ?? process.stderr;
        if (!input.isTTY || !output.isTTY) throw new HubError('Task approval requires an interactive terminal.');
        const terminal = createInterface({ input, output });
        terminal.setPrompt(`Approve ${id}${isDeploy ? ' for deployment' : ' for work'}? Type yes to confirm: `);
        terminal.prompt();
        let confirmed = false;
        for await (const answer of terminal) {
          confirmed = answer.trim().toLowerCase() === 'yes';
          break;
        }
        if (!confirmed) throw new HubError('Task approval cancelled.');
        const t = await hub().approveTask({ taskId: id, scope: isDeploy ? 'deploy' : null, by: 'user', note });
        if (isDeploy) {
          return emit(t, t.alreadyApproved
            ? `${t.id} was already approved to deploy (${t.title}).`
            : `Approved ${t.id} to deploy: ${t.title}. The hub can deploy it now.`);
        }
        return emit(t, t.alreadyApproved
          ? `${t.id} was already approved (${t.title}).`
          : `Approved ${t.id}: ${t.title}. The hub can work on it now.`);
      }
      if (sub === 'priority') {
        const id = needArg(rest[0], 'hub task priority AH-0042 1');
        const priority = needArg(rest[1], `hub task priority ${id} 0|1|2|3`);
        const agent = values.agent || process.env.HUB_AGENT || 'user';
        const t = await hub().setPriority({ taskId: id, priority, agent, role: values.role, note: values.note });
        if (!t.changed) return emit(t, `${t.id} is already P${t.priority}.`);
        return emitTask(t, `Set ${t.id} to P${t.priority}.`, t.id);
      }
      if (sub === 'workflow') {
        const id = needArg(rest[0], 'hub task workflow AH-0042 [full]');
        if (!rest[1]) {
          const t = await hub().getTask(id);
          return emitTask(t, t.workflow ? workflowLines(t).join('\n') : `${t.id} has no workflow (it uses the phases as before). Give it one: hub task workflow ${t.id} <name>`, t.id);
        }
        const agent = values.agent || process.env.HUB_AGENT || 'user';
        const person = !values.agent && !process.env.HUB_AGENT && asPerson(values, ctx, 'hub task workflow');
        const t = await hub().setWorkflow({ taskId: id, workflow: rest[1], agent, note: values.note ?? rest.slice(2).join(' '), person });
        return emitTask(t, [`${t.id} now follows the ${t.workflow} workflow: ${formatSteps(t.steps)}`,
          ...(t.backTo ? [`It went back to ${stepLabel(t.backTo)}, a step it hadn't done.`] : [])].join('\n'), t.id);
      }
      if (sub === 'skip') {
        const id = needArg(rest[0], 'hub task skip AH-0042 plan --note "why"');
        const step = needArg(rest[1], `hub task skip ${id} plan --note "why"`);
        const agent = values.agent || process.env.HUB_AGENT || 'user';
        const person = !values.agent && !process.env.HUB_AGENT && asPerson(values, ctx, 'hub task skip');
        const t = await hub().skipStep({ taskId: id, step, agent, why: values.note ?? rest.slice(2).join(' '), person });
        return emitTask(t, t.unchanged ? `${t.id} already skips ${step}.` : `${t.id} skips ${step}. Steps left: ${(effectiveSteps(t) || []).map(stepLabel).join(' -> ')}`, t.id);
      }
      if (sub === 'live') {
        const id = needArg(rest[0], 'hub task live AH-0042 on|off');
        const on = needArg(rest[1], `hub task live ${id} on|off`).toLowerCase();
        if (!['on', 'off'].includes(on)) throw new HubError(`Use hub task live ${id} on or off.`);
        const t = await hub().setGoesLive({ taskId: id, on: on === 'on', agent: values.agent || process.env.HUB_AGENT || 'user', note: values.note || '' });
        return emitTask(t, `${t.id} ${t.goesLive ? 'goes live: it runs its runbook and deploy steps (the deploy still waits for the person\'s OK)' : 'does not go live: no runbook or deploy steps'}.`, t.id);
      }
      if (sub === 'ci') {
        const id = needArg(rest[0], 'hub task ci AH-0042');
        const task = await hub().getTask(id);
        if (!prLinks(task).length) throw new HubError(`${task.id} has no pull request linked. Link it: hub task link ${task.id} pr <url>`);
        if (process.env.HUB_CLOUD === '1') {
          if (!task.ci) throw new HubError(`The online hub can't read GitHub. Run hub task ci ${task.id} on a computer signed in to GitHub.`);
          return emitTask(task, `${ciSummary(task.ci)} (checked ${relTime(task.ci.at, now)}).`, task.id);
        }
        const t = await checkTaskCi(hub(), gh(), task);
        const lines = [`${ciSummary(t.ci)}.`];
        if (t.movedTo) lines.push(`Its review had passed, so it moved on to ${t.movedTo}.`);
        else if (t.ciHold) lines.push(`Its review passed; it moves on to ${t.ciHold.next} once the tests pass.`);
        for (const w of t.warnings || []) lines.push(`Note: ${w}`);
        return emitTask(t, lines.join('\n'), t.id);
      }
      if (sub === 'phase' || sub === 'move') {
        const agent = forceAgent(values, ctx, 'hub task phase');
        const id = needArg(rest[0], 'hub task phase AH-0042 review --agent claude');
        const phase = needArg(rest[1], `hub task phase ${id} review --agent ${agent}   (phases: ${PHASES.join(', ')})`);
        const ciNotes = await refreshCi(id, phase);
        const current = await hub().getTask(id).catch(() => null);
        const queuedPrs = await readQueuedPrs(current);
        const t = await hub().setPhase({ taskId: id, phase, agent, role: values.role, note: values.note ?? rest.slice(2).join(' '), keep: values.keep, force: values.force, queuedPrs });
        if (t.waitingReview) {
          return emitTask(t, `${t.id} is waiting for another AI to review the ${t.review.phase} work (this project's review gates are on).\n` +
            `It moves to ${t.review.next} by itself once the review passes. It's back in the queue for a reviewer; you can take other work.`, t.id);
        }
        const lines = [`${t.id}: ${t.from} -> ${t.phase}${t.status === 'claimed' ? ` (still yours, as ${t.claimedRole})` : t.status === 'todo' ? ' (back in the queue for whoever takes the next step)' : ''}`];
        for (const w of [...ciNotes, ...t.warnings]) lines.push(`Note: ${w}`);
        return emitTask(t, lines.join('\n'), t.id);
      }
      if (sub === 'note') {
        const agent = requireAgent(values);
        const id = needArg(rest[0], 'hub task note AH-0042 "Found the cause" --agent claude');
        const t = await hub().addTaskNote({ taskId: id, agent, role: values.role, note: values.note ?? rest.slice(1).join(' ') });
        return emitTask(t, `Added to ${t.id}'s history.`, t.id);
      }
      if (sub === 'link') {
        const id = needArg(rest[0], 'hub task link AH-0042 pr https://github.com/...');
        const kind = needArg(rest[1], `hub task link ${id} pr <url>`);
        const url = rest.slice(2).join(' ');
        const current = await hub().getTask(id).catch(() => null);
        const isPrLink = String(kind).trim().toLowerCase() === 'pr' || taskPrLinks({ links: { [kind]: url } }).length > 0;
        const queuedPrs = isPrLink && current && (current.review || phaseOf(current) === 'review')
          ? await readQueuedPrs({ ...current, links: { ...(current.links || {}), [kind]: url } })
          : null;
        const t = await hub().linkTask({ taskId: id, kind, url, agent: values.agent || process.env.HUB_AGENT || 'user', builder: values.builder, queuedPrs });
        return emitTask(t, `Linked to ${t.id}: ${rest[1]} -> ${url}`, t.id);
      }
      if (sub === 'review') {
        const agent = forceAgent(values, ctx, 'hub task review');
        const id = needArg(rest[0], 'hub task review AH-0042 pass --agent codex');
        const verdict = needArg(values.verdict || rest[1], `hub task review ${id} pass|changes|fail --agent ${agent} --note "..."`);
        const note = values.note ?? rest.slice(2).join(' ');
        // GH-350: a passed code review moves the task on only once its tests pass: read them first.
        const ciNotes = await refreshCi(id, 'done');
        const sharedCfg = await hub().configWithShared();
        const runCfg = reviewRunSettings(sharedCfg);
        const current = await hub().getTask(id);
        const targetPrs = githubMode !== 'off' && runCfg.postToPr
          ? await allowedTaskPrs(current, sharedCfg)
          : [];
        let t;
        if (targetPrs.length) {
          const deferPost = githubMode === 'defer' || process.env.HUB_CLOUD === '1';
          const staged = await hub().stageReview({
            taskId: id, agent, verdict, note, then: values.then, force: values.force,
            prs: targetPrs, posting: !deferPost, config: sharedCfg,
          });
          if (deferPost) {
            return emitTask(
              staged,
              `Saved ${agent}'s review verdict (${staged.pendingReviewPost.verdict.toUpperCase()}) on ${staged.id}. The review stays open and will be marked done once hub github sync posts it to the pull request.`,
              staged.id,
            );
          }
          let postedPrs;
          try {
            postedPrs = await postPendingReviewToPrs(gh(), staged.id, staged.pendingReviewPost);
          } catch (e) {
            await hub().failPendingReviewPost({ taskId: staged.id, error: e.message, prs: e.prs, config: sharedCfg });
            throw new HubError(`Saved ${agent}'s review verdict in the hub, but couldn't post the comment to the pull request (${e.message}). The review stays open and will be retried.`);
          }
          t = await hub().completePendingReview({ taskId: staged.id, prs: postedPrs, config: sharedCfg });
        } else {
          t = await hub().review({ taskId: id, agent, verdict, note, then: values.then, force: values.force, config: sharedCfg });
        }
        const lines = [`Review of ${t.id}'s ${t.reviewed} work: ${t.verdict.toUpperCase()}.`];
        if (t.movedTo && t.verdict === 'pass') lines.push(`It moved on to ${t.movedTo}.`);
        else if (t.ciHold && t.verdict === 'pass') lines.push(`It moves on to ${t.ciHold.next} by itself once the automatic tests (CI) on its pull request pass; if they fail, it goes back to code.`);
        else if (t.verdict === 'pass') lines.push(`Move it on when ready:  hub task phase ${t.id} <next phase> --agent ${agent}`);
        else lines.push(`It's back${t.movedTo ? ` in ${t.movedTo}` : ''} for ${t.returnedTo || 'its author'} to ${t.verdict === 'fail' ? 'redo, then another review' : 'make the changes, then move on (no second review needed)'}.`);
        for (const w of [...ciNotes, ...t.warnings]) lines.push(`Note: ${w}`);
        return emitTask(t, lines.join('\n'), t.id);
      }
      if (sub === 'gates') {
        const p = project();
        const want = (rest[0] || '').toLowerCase();
        if (!['on', 'off'].includes(want)) {
          const pr = await hub().getProject(p);
          const on = gatesEnabled(pr);
          return emit({ project: p, gates: on, ...(!on && { offBy: pr.gatesOffBy }) }, `Review gates for "${p}" are ${on ? 'ON: work must pass a review by another AI before the task moves on' : `OFF (turned off by ${pr.gatesOffBy}): moving on without a review gives a warning`}.\nChange:  hub task gates on|off (off: only the person, in a terminal)`);
        }
        // AH-0167: gates are on unless the person turns them off; no AI can.
        if (want === 'off') {
          if (ctx.viaMcp || values.agent || process.env.HUB_AGENT) {
            throw new HubError('Only the person can turn review gates off: they run  hub task gates off  in a terminal, without --agent.');
          }
          requireInteractivePerson(ctx, values, 'hub task gates off');
          refuseInsideJob('hub task gates off', ctx);
        }
        const on = await hub().setGates(p, want === 'on', { by: want === 'off' ? 'user' : null });
        return emit({ project: p, gates: on }, on
          ? `Review gates ON for "${p}": every phase's work (triage, planning, spec, design, dev, runbook, deploy) must pass a review by a different AI before the task moves on.`
          : `Review gates OFF for "${p}": moving on without a review gives a warning only.`);
      }
      if (sub === 'reviewers') {
        const p = project();
        const pairs = rest.filter(Boolean);
        const fmt = (r) => (Object.keys(r).length ? Object.entries(r).map(([ph, a]) => `  ${ph.padEnd(9)} ${a}`).join('\n') : '  (none: any other AI reviews every phase)');
        if (!pairs.length) {
          const pr = await hub().getProject(p);
          const r = pr?.reviewers || {};
          return emit({ project: p, reviewers: r }, `Who reviews each phase's work in "${p}":\n${fmt(r)}\nChange:  hub task reviewers planning=antigravity spec=antigravity   (planning= clears it)`);
        }
        const map = {};
        for (const pair of pairs) {
          const m = pair.match(/^([a-z]+)=(.*)$/i);
          if (!m) throw new HubError(`Use phase=agent, e.g. hub task reviewers spec=antigravity (got "${pair}")`);
          map[m[1].toLowerCase()] = m[2];
          // AH-0191: an AI whose agents.<ai>.kinds leaves out review can't be a phase's reviewer.
          const who = String(m[2] || '').trim().toLowerCase();
          const refused = who && kindRefusal(who, 'review', agentKindsSettings(readConfig()).kinds);
          if (refused) throw new HubError(`${refused}, so it can't be the ${m[1].toLowerCase()} reviewer.`);
        }
        const r = await hub().setReviewers(p, map);
        return emit({ project: p, reviewers: r }, `Who reviews each phase's work in "${p}":\n${fmt(r)}\n` +
          'Only that AI is handed those reviews, unless it did the work itself or is out of usage; then any other AI is.');
      }
      if (sub === 'board' || sub === 'list') {
        const groups = await hub().board({ project: project(), all: values.all });
        const lines = [`Task board${values.all ? ' (all projects)' : `: ${project()}`}`];
        for (const ph of PHASES) {
          if (!groups[ph].length) continue;
          lines.push('', `${ph.toUpperCase()} (${groups[ph].length})`);
          for (const t of groups[ph]) lines.push('  ' + (values.all ? `${t.project.padEnd(14)} ` : '') + fmtTask(t, now));
        }
        if (lines.length === 1) lines.push('', 'No tasks yet. Add one: hub task new "title"');
        return emit(groups, lines.join('\n'));
      }
      throw new HubError(`Unknown: hub task ${sub}. Use: hub task new | board | show | approve | priority | phase | ci | workflow | skip | live | review | gates | reviewers | note | link`);
    }

    case 'tasks': {
      const p = values.all ? undefined : project();
      if (values.done) {
        const done = await hub().doneTasks({ project: p, limit: limit ?? 20 });
        return emit(done, done.length ? done.map((t) => fmtTask(t, now) + (t.summary ? `\n    ${t.summary}` : '')).join('\n') : 'No finished tasks yet.');
      }
      const open = await hub().openTasks(p);
      const h = hub();
      const rows = open.map((t) => ({ ...t, stale: h.isStale(t, now) }));
      const text = rows.length
        ? rows.map((t) => (values.all ? `${t.project.padEnd(16)} ` : '') + fmtTask(t, now)).join('\n')
        : `No open tasks${p ? ` in "${p}"` : ''}.`;
      return emit(rows, text);
    }

    case 'show': {
      const id = needArg(args[0], 'hub show t-abc12');
      if (id.startsWith('n-')) {
        const n = await hub().getNote(id);
        return emitRecalled(n, fmtNote(n, now, true));
      }
      const { t, text } = await showTask(hub(), id, now);
      return emitRecalled(t, text);
    }

    case 'claim': {
      const agent = requireAgent(values);
      const t = await hub().claim({ agent, project: project(), taskId: args[0], force: values.force, role: values.role });
      if (!t) return emit(null, `No open tasks in "${project()}".`);
      return emit(t, `${t.resumed ? 'Still yours' : 'Claimed'}: ${t.id}  ${t.title} (phase ${t.phase}, as ${t.claimedRole})${t.tookOverFrom ? ` (taken over from ${t.tookOverFrom})` : ''}`);
    }

    case 'done': {
      const agent = forceAgent(values, ctx, 'hub done');
      const ciNotes = await refreshCi(args[0], 'done');
      const current = args[0] ? await hub().getTask(args[0]).catch(() => null) : null;
      const queuedPrs = await readQueuedPrs(current);
      const t = await hub().done({ taskId: args[0], agent, summary: values.summary, force: values.force, queuedPrs });
      if (t.waitingReview) {
        return emitTask(t, `${t.id} is waiting for another AI to review the ${t.review.phase} work (this project's review gates are on).\n` +
          'It is done by itself once the review passes, with your summary kept. It\'s back in the queue for a reviewer; you can take other work.', t.id);
      }
      const lines = [`Done: ${t.id}  ${t.title}`];
      for (const w of [...ciNotes, ...(t.warnings || [])]) lines.push(`Note: ${w}`);
      return emitTask(t, lines.join('\n'), t.id);
    }

    case 'release': {
      const agent = requireAgent(values);
      const t = await hub().release({ taskId: needArg(args[0], 'hub release t-abc12 --agent claude'), agent });
      return emitTask(t, `Released ${t.id}; it's back in the queue.`, t.id);
    }

    case 'handoff': {
      const agent = requireAgent(values);
      const h = await hub().handoff({
        agent,
        project: project(),
        summary: values.summary ?? args.join(' '),
        next: values.next,
        taskId: values.task,
        files: list(values.files),
      });
      const lines = [`Handoff saved for ${h.project}. The next agent will see it when it runs hub start.`];
      for (const t of h.released) lines.push(`  ${t.id} ${t.title}: ${t.status === 'todo' ? 'back in the queue, to be continued first' : t.status}`);
      return emitTask(h, lines.join('\n'), h.released.map((t) => t.id));
    }

    case 'last': {
      const hs = await hub().handoffHistory({ project: values.all ? undefined : project(), limit: limit ?? 5 });
      return emitRecalled(hs, hs.length ? hs.map((x) => (values.all ? `[${x.project}] ` : '') + fmtHandoff(x, now)).join('\n\n') : 'No handoffs yet.');
    }

    case 'note': {
      if (args[0] === 'answer' && /^n-/.test(args[1] || '')) {
        const answer = values.note ?? values.body ?? args.slice(2).join(' ');
        if (!answer.trim() && !values['settled-by']) throw new HubError(`What's the answer? e.g. hub note answer ${args[1]} "Yes, because ..." [--settled-by <note-id>]`);
        const n = await hub().editNote({ id: args[1], answer, settledBy: values['settled-by'], agent: values.agent || process.env.HUB_AGENT || 'user' });
        return emit(n, `Answered ${n.id}: ${n.title}`);
      }
      if (args[0] === 'edit' && /^n-/.test(args[1] || '')) {
        const n = await hub().editNote({
          id: args[1],
          title: values.title,
          body: values.body,
          tags: values.tags != null ? list(values.tags) : undefined,
          type: values.type,
          confidence: values.confidence,
          status: values.status,
          severity: values.severity,
          evidence: values.evidence,
          method: values.method,
          agent: values.agent || process.env.HUB_AGENT || 'user',
        });
        return emit(n, `Updated ${n.id} (now version ${n.version}; the previous version is kept): ${noteBadge(n)}${n.title}`);
      }
      const title = needArg(args.join(' '), 'hub note "Competitor pricing" --body "..." --tags pricing');
      const n = await hub().addNote({
        title,
        body: values.body,
        type: values.type || 'note',
        tags: list(values.tags),
        source: values.source,
        project: values.global ? null : project(),
        taskIds: list(values.task),
        agent: values.agent || process.env.HUB_AGENT || 'user',
        confidence: values.confidence,
        evidence: values.evidence,
        method: values.method,
        status: values.status,
        severity: values.severity,
        replaces: values.replaces,
      });
      return emit(n, `Saved ${n.type === 'note' ? 'note' : n.type} ${n.id}${n.project ? ` (${n.project})` : ' (all projects)'}: ${n.title}` +
        (n.replaces ? `\n${n.replaces} is now marked amended (kept as history).` : '') +
        (n.guardNotes?.length ? `\n${n.guardNotes.map((w) => `Note: ${w}`).join('\n')}` : ''));
    }

    case 'kb': {
      if (args[0] === 'agents') {
        if (values.plan?.length || values.account) {
          const plans = {};
          const known = AGENT_PROFILES.map((p) => p.agent);
          for (const pv of values.plan || []) {
            const m = String(pv).match(/^\s*([\w.-]+)\s*=\s*(.+?)\s*$/);
            if (!m) throw new HubError(`Give each plan as name=plan, e.g. --plan "claude=Pro" (names: ${known.join(', ')})`);
            if (!known.includes(m[1].toLowerCase())) throw new HubError(`Unknown AI "${m[1]}". Names: ${known.join(', ')}`);
            plans[m[1].toLowerCase()] = m[2];
          }
          await hub().setAgentAccounts({ plans, account: values.account, agents: known });
        }
        const lines = ['Knowledge-base entries for each AI tool (all projects):'];
        const out = [];
        for (const r of await addAgentProfiles(hub())) {
          out.push(r);
          lines.push(`  ${r.note.id}  ${r.note.title}: ${{ added: 'added', updated: 'updated (old version kept)', unchanged: 'already up to date' }[r.result]}`);
        }
        lines.push('', 'Read one: hub show <id>    All of them: hub search "AI agent"');
        return emit(out.map((r) => ({ id: r.note.id, title: r.note.title, result: r.result })), lines.join('\n'));
      }
      const ns = await hub().listNotes({ project: values.all ? undefined : project(), type: values.type, status: values.status, limit: limit ?? 30 });
      return emitRecalled(ns, ns.length ? ns.map((n) => fmtNote(n, now)).join('\n') + '\n\nRead one in full: hub show <note-id>' : 'No knowledge entries yet. Add one: hub note "title" --type decision --body "..."');
    }

    case 'memory': {
      const m = await hub().memory(project());
      return emitRecalled(m, fmtMemory(m) || `No decisions, gotchas, open findings or open questions for "${project()}" yet. Add one: hub note "title" --type decision --body "..."`);
    }

    case 'export': {
      const cfg = readConfig() || {};
      if (args[0] === 'setup') {
        const repo = needArg(args[1], 'hub export setup critchie18/agent-hub-kb');
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new HubError('Give the repository as owner/name, e.g. critchie18/agent-hub-kb');
        const dir = values.to ? expandHome(values.to, cwd) : path.join(os.homedir(), repo.split('/')[1]);
        if (!isGitRepo(dir)) {
          if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new HubError(`${dir} already exists and isn't a git repository. Choose another folder with --to <folder>.`);
          try {
            execFileSync('git', ['clone', '-q', `https://github.com/${repo}.git`, dir], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 });
          } catch (e) {
            throw new HubError(`Couldn't download ${repo}: ${String(e.stderr || e.message).split('\n')[0]}\nCreate it first on GitHub (empty, private), and make sure you're signed in (gh auth status).`);
          }
        }
        writeConfig({ ...cfg, exportDir: dir, exportRepo: repo });
        return emit({ dir, repo }, `Export linked: ${repo} -> ${dir}\nNow run:  hub export`);
      }
      const dir = values.to ? expandHome(values.to, cwd) : cfg.exportDir;
      if (!dir) throw new HubError('No export folder yet. Create an empty private repository on GitHub (e.g. agent-hub-kb), then run:\n  hub export setup <owner/repo>');
      const repoFolder = isGitRepo(dir);
      if (repoFolder) gitPull(dir);
      const data = await collect(hub());
      writeExport(dir, render({ ...data, generatedAt: now }));
      let result = 'written (not a git repository, so nothing was committed)';
      if (repoFolder) {
        const r = gitCommitPush(dir, `Agent Hub export: ${data.notes.length} knowledge entries, ${data.tasks.length} tasks`, !values['no-push']);
        result = { unchanged: 'nothing changed since the last export', committed: 'committed (not pushed: --no-push)', pushed: `committed and pushed${cfg.exportRepo ? ` to https://github.com/${cfg.exportRepo}` : ''}` }[r];
      }
      return emit({ dir, notes: data.notes.length, tasks: data.tasks.length, result }, `Exported ${data.notes.length} knowledge entries and ${data.tasks.length} tasks to ${dir}: ${result}.`);
    }

    case 'github': {
      const sub = (args[0] || 'status').toLowerCase();
      const p = project();
      if (sub === 'link') {
        let repo = args[1] ? parseRepo(args[1]) : null;
        if (args[1] && !repo) throw new HubError('Give the repository as owner/name, e.g. hub github link critchie18/agent-hub');
        if (!repo) {
          try {
            repo = parseRepo(readOriginUrl(cwd) || ''); // read from the config file, not git (AH-0266)
          } catch {
            // not a git repository, or no "origin"
          }
          if (!repo) throw new HubError("This folder isn't a GitHub repository. Say which one: hub github link <owner/repo>");
        }
        if (!(await gh().repoExists(repo))) {
          throw new HubError(`Can't reach ${repo} on GitHub. Check the name, and that you're signed in with access to it:  gh auth status`);
        }
        if (values['dry-run']) {
          const plan = await planLink(hub(), gh(), p, repo, { importIssues: !values['no-import'] });
          const lines = [`GitHub link dry run for "${p}" (${repo})`,
            `  Issues to create (${plan.created.length}):`, ...plan.created.map(({ task, title }) => `    ${task}  ${title}`),
            `  Issues to import (${plan.imported.length}):`, ...plan.imported.map(({ issue, title }) => `    #${issue}  ${title}`),
            `  Issues to bind (${plan.bound.length}):`, ...plan.bound.map(({ task, issue, title }) => `    #${issue} → ${task}  ${title}`)];
          return emit(plan, lines.join('\n'));
        }
        await linkProject(hub(), p, repo);
        const sm = await syncProject(hub(), gh(), p, { importIssues: !values['no-import'], autoApprove: readConfig()?.github?.trustedAssociations });
        const lines = [`Linked "${p}" to https://github.com/${repo}.`];
        lines.push(`  ${sm.pushed} task(s) sent to GitHub as issues${sm.imported.length ? `; ${sm.imported.length} open issue(s) added as tasks: ${sm.imported.join(', ')}` : ''}.`);
        if (sm.imported.length) lines.push('  Approve imported issues that are waiting:  hub task approve <id>');
        for (const w of sm.warnings) lines.push(`Note: GitHub not updated for ${w}`);
        lines.push('From now on, task changes appear on the issues, and closing an issue closes its task.');
        return emit({ project: p, ...sm }, lines.join('\n'));
      }
      if (sub === 'sync') {
        if (githubMode) return emit({ project: p, skipped: true }, `GitHub sync is ${githubMode === 'off' ? 'disabled' : 'deferred'}.`);
        const sm = await syncProject(hub(), gh(), p, { importIssues: !values['no-import'], autoApprove: readConfig()?.github?.trustedAssociations });
        const lines = [`GitHub sync for "${p}" (${sm.repo}):`,
          `  new issues added as tasks: ${sm.imported.length ? sm.imported.join(', ') : 'none'}`,
          `  closed on GitHub: ${sm.closed.join(', ') || 'none'}    reopened on GitHub: ${sm.reopened.join(', ') || 'none'}`,
          `  comments added to task history: ${sm.comments}    tasks sent to GitHub: ${sm.pushed}`];
        if (sm.imported.length || sm.reopened.length || sm.comments) lines.push('  Approve synced tasks that are waiting:  hub task approve <id>');
        for (const w of sm.warnings) lines.push(`Note: not updated: ${w}`);
        return emit({ project: p, ...sm }, lines.join('\n'));
      }
      if (sub === 'status') {
        const pr = await hub().getProject(p);
        if (!pr?.github?.repo) return emit({ project: p, repo: null }, `"${p}" isn't linked to GitHub. Link it:  hub github link [owner/repo]`);
        const snap = await hub().col('tasks').where('project', '==', p).get();
        const ts = snap.docs.map((d) => d.data());
        const withIssue = ts.filter((t) => t.github?.issue && t.github.repo === pr.github.repo).length;
        const waiting = snap.docs.filter((d) => d.data().githubDirty).map((d) => d.id);
        const pulled = pr.github.pulledAt ? relTime(pr.github.pulledAt, now) : 'never';
        return emit({ project: p, repo: pr.github.repo, withIssue, waiting, pulledAt: pr.github.pulledAt || null },
          [`"${p}" is linked to https://github.com/${pr.github.repo}`, `  ${withIssue} of ${ts.length} task(s) have an issue; last checked ${pulled}.`,
            waiting.length ? `  Waiting to be sent: ${waiting.join(', ')} (run  hub github sync)` : '  Nothing waiting to be sent.'].join('\n'));
      }
      if (sub === 'unlink') {
        const was = await unlinkProject(hub(), p);
        return emit({ project: p, unlinked: was }, was ? `"${p}" is no longer linked to GitHub. Its tasks and issues are kept as they are.` : `"${p}" wasn't linked to GitHub.`);
      }
      throw new HubError(`Unknown: hub github ${sub}. Use: hub github link | sync | status | unlink`);
    }

    case 'online': {
      const o = await import('./online.js');
      const sub = (args[0] || 'status').toLowerCase();
      if (sub === 'setup' || sub === 'update') {
        const r = await o.onlineDeploy(hub(), { region: values.region, print, setup: sub === 'setup' });
        return values.json ? print(JSON.stringify(r, null, 2)) : undefined;
      }
      if (sub === 'status') {
        const r = await o.onlineStatus();
        return emit(r, r.text);
      }
      if (sub === 'passcode') return print(await o.onlinePasscode(hub(), { keep: values.keep }));
      if (sub === 'token') return print(await o.onlineToken(hub(), needArg(values.agent, 'hub online token --agent grok-bot'), values.note));
      if (sub === 'signout') return print(await o.onlineSignout(hub()));
      if (sub === 'off') return print(await o.onlineOff());
      throw new HubError(`Unknown: hub online ${sub}. Use: hub online setup | update | status | passcode | token | signout | off`);
    }

    case 'serve': {
      // The online hub (Google Cloud Run runs this). Keeps running until stopped.
      const { startRemote } = await import('./remote.js');
      await startRemote({ getHub: ctx.getHub, run });
      return new Promise(() => {});
    }

    case 'broker': {
      // AH-0241: the job broker, run by the hub service as the operator. Keeps running until stopped.
      refuseInsideJob('hub broker', ctx);
      const { startBroker } = await import('./broker.js');
      const socketPath = brokerSocketSetting(readConfig());
      if (!socketPath) throw new HubError('Set jobs.brokerSocket in ~/.agent-hub/config.json first (for example "/run/agent-hub/broker.sock"). See docs/plans/AH-0241-separate-ai-user.md.');
      await startBroker({ socketPath });
      return new Promise(() => {});
    }

    case 'mcp': {
      // An MCP server on stdin/stdout for the AI tools (registered by hub setup-agents).
      const agent = values.agent || process.env.HUB_AGENT || null;
      return serveMcp({ ...ctx.mcpIO, run, ctx: { ...ctx, cwd }, agent, desktop: values.desktop });
    }

    case 'statusline': {
      // Claude Code's status line: shows usage, and saves it so the hub can warn before Claude runs out.
      // Never fails: whatever happens, print a line.
      let input = {};
      try {
        input = parseHookInput(ctx.stdin !== undefined ? ctx.stdin : await readStdin(1500));
      } catch {
        // keep going
      }
      const rl = input.rate_limits || {};
      try {
        if (rl.five_hour || rl.seven_day) {
          fs.mkdirSync(hubDir(), { recursive: true });
          fs.writeFileSync(usagePath(), JSON.stringify({ at: now.toISOString(), observedAt: now.toISOString(), five_hour: rl.five_hour || null, seven_day: rl.seven_day || null }));
        }
      } catch {
        // not important
      }
      const bits = [input.model?.display_name, input.workspace?.current_dir ? path.basename(input.workspace.current_dir) : null].filter(Boolean);
      const pct = (w) => (typeof w?.used_percentage === 'number' ? `${Math.round(w.used_percentage)}%` : null);
      if (pct(rl.five_hour)) bits.push(`5h ${pct(rl.five_hour)}`);
      if (pct(rl.seven_day)) bits.push(`week ${pct(rl.seven_day)}`);
      const alert = usageAlert({ five_hour: rl.five_hour, seven_day: rl.seven_day });
      if (alert) bits.push('near the limit: hand off');
      return print(bits.join(' · ') || 'Claude Code');
    }

    case 'hook': {
      // Run by Claude Code (see hub setup-agents). Never fails and never prints errors:
      // a broken hook must not get in the way of the session.
      const kind = (args[0] || '').toLowerCase();
      try {
        const input = parseHookInput(ctx.stdin !== undefined ? ctx.stdin : await readStdin());
        const where = input.cwd || cwd;
        const p = resolveProject(values.project, where);
        const agent = values.agent || 'claude';
        const h = hub();
        if (kind === 'stop-failure') {
          // Claude hit its usage limit mid-turn. Mark it out until the limit resets, and leave a
          // handoff (with any unsaved files) so the next AI picks the work up with "continue".
          if (input.error && input.error !== 'rate_limit') return;
          const u = readUsage(now, 24 * 3600e3);
          const resets = [u?.five_hour, u?.seven_day].filter((w) => w?.used_percentage >= 80 && w.resets_at).map((w) => resetTime(w.resets_at)).filter((d) => d > now);
          // No reading to say when it resets (a job's sign-in has no status line): hold it for the
          // default time, as dispatch does for the other AIs (PR #342), rather than until further
          // notice, which nothing would ever end (the loop starts no job for an AI marked out).
          const until = resets.length ? new Date(Math.max(...resets.map((d) => d.getTime())))
            : new Date(now.getTime() + DEFAULT_HOLD_MINUTES * 60_000);
          await withTimeout(h.setOut({ agent, until, note: 'usage limit reached (noticed by the hub)' }), 12000);
          const proj0 = await withTimeout(h.getProject(p), 12000);
          if (!proj0) return;
          const changed = gitChanges(where);
          const next = await withTimeout(h.nextAgent(agent), 12000).catch(() => null);
          const last = String(input.last_assistant_message || '').replace(/\s+/g, ' ').slice(0, 300);
          await withTimeout(h.handoff({
            agent, project: p,
            summary: `${agent} hit its usage limit mid-task${until ? ` (back ${when(until)})` : ''}. ${last ? `Its last message: "${last}"` : ''}`.trim(),
            next: changed && changed.length
              ? `Unsaved work in the folder (not committed): ${changed.slice(0, 15).join(', ')}${changed.length > 15 ? ', ...' : ''}. Review it, commit it, then continue the task.`
              : 'Pull, then continue the task from its history.',
            files: changed ? changed.slice(0, 15) : [],
            mayRefuse: false, // automatic: its secrets are redacted and hidden text stripped instead (AH-0115)
          }), 12000);
          if (next) print(`Agent Hub: handed off; next in your order: ${next}`);
          return;
        }
        const proj = await withTimeout(h.getProject(p), 12000);
        if (!proj) return; // not a hub project
        if (kind === 'session-start') {
          const [st, mem] = await withTimeout(Promise.all([h.status(p), h.memory(p)]), 12000);
          const mine = st.claimed.filter((t) => t.claimedBy === agent);
          const lines = [`Agent Hub: this folder is the hub project "${p}"; you are the agent \`${agent}\`.`];
          if (mine.length) lines.push(`You have claimed: ${mine.map((t) => `${t.id} [${phaseOf(t)}] ${t.title}`).join('; ')}.`);
          lines.push(`Before starting work, run:  hub start --agent ${agent}   (it gives you the last handoff and a task).`);
          if (st.lastHandoff) lines.push(`Last handoff (${st.lastHandoff.agent}, ${relTime(st.lastHandoff.at, now)}): ${st.lastHandoff.summary}${st.lastHandoff.next ? ` / next: ${st.lastHandoff.next}` : ''}`);
          lines.push(`Open tasks: ${st.claimed.length + st.todo.length}.`);
          const m = fmtMemory(mem);
          if (m) lines.push('', m);
          const alert = usageAlert(readUsage(now));
          if (alert) lines.push('', `Your ${alert.window} usage is at ${alert.pct}%: keep commits small and pushed, and hand off (hub handoff) before you run out.`);
          return print(labelRecalled(lines.join('\n')).slice(0, 9000));
        }
        if (kind === 'stop') {
          if (input.stop_hook_active) return;
          // Nearly out of usage: hand off now, while there's still room to do it (once per session and limit window).
          const alert = usageAlert(readUsage(now));
          if (alert) {
            const state = readHookState();
            const key = `usage:${input.session_id || 'session'}:${alert.window}:${alert.resetsAt || ''}`;
            if (!state.reminded?.[key]) {
              state.reminded = { ...Object.fromEntries(Object.entries(state.reminded || {}).slice(-50)), [key]: now.toISOString() };
              writeHookState(state);
              const next = await withTimeout(h.nextAgent(agent), 12000).catch(() => null);
              const reset = resetTime(alert.resetsAt);
              return print(JSON.stringify({
                decision: 'block',
                reason: `Agent Hub: your ${alert.window} usage is at ${alert.pct}%${reset ? ` (it resets ${when(reset)})` : ''}. Before you run out: commit and push your work, ` +
                  `then  hub handoff --agent ${agent} --summary "what you did" --next "the exact next step"  and  hub out ${agent}${reset ? ` --until "${reset.toISOString()}"` : ''}. ` +
                  `Then tell the user it's handed off${next ? ` and they can continue in ${next}` : ''}.`,
              }));
            }
          }
          const st = await withTimeout(h.status(p), 12000);
          // Only for real work: a task claimed for a while. Once per session and task, so it never nags.
          const mine = st.claimed.filter((t) => t.claimedBy === agent && now - (t.claimedAt?.getTime?.() ?? now) > 15 * 60e3);
          if (!mine.length) return;
          const state = readHookState();
          const key = `${input.session_id || 'session'}:${mine.map((t) => t.id).join(',')}`;
          if (state.reminded?.[key]) return;
          state.reminded = Object.fromEntries(Object.entries(state.reminded || {}).slice(-50));
          state.reminded[key] = now.toISOString();
          writeHookState(state);
          const ids = mine.map((t) => t.id).join(', ');
          return print(JSON.stringify({
            decision: 'block',
            reason: `Agent Hub: you still have ${ids} claimed. If you're only pausing for the user's reply, just stop again. Otherwise, before stopping: ` +
              `if the work is finished, run  hub done <id> --agent ${agent} --summary "..."  (or move it on with  hub task phase <id> <next phase>); ` +
              `if not, commit and push, then  hub handoff --agent ${agent} --summary "what you did" --next "the exact next step". ` +
              'Record anything the other AIs must know with  hub note "title" --type decision|gotcha|finding --body "...".',
          }));
        }
      } catch {
        // stay quiet
      }
      return;
    }

    case 'notes': {
      const ns = await hub().recentNotes({ project: values.project ? project() : undefined, limit: limit ?? 10 });
      return emitRecalled(ns, ns.length ? ns.map((n) => fmtNote(n, now)).join('\n') : 'No notes yet.');
    }

    case 'search': {
      const q = needArg(args.join(' '), 'hub search "pricing research"');
      const ns = await hub().searchNotes(q, { project: values.project ? project() : undefined, limit: limit ?? 10 });
      return emitRecalled(ns, ns.length ? ns.map((n) => fmtNote(n, now)).join('\n') + '\n\nRead one in full: hub show <note-id>' : `No notes match "${q}".`);
    }

    case 'out': {
      const agent = needArg(args[0] || values.agent, 'hub out claude --until 3pm');
      const until = values.until ? parseUntil(values.until, now) : null;
      const a = await hub().setOut({ agent, until, note: values.note });
      return emit(a, `${a.name} marked out of usage ${until ? `until ${when(until)} (${relTime(until, now)})` : 'until you run hub back ' + a.name}.`);
    }

    case 'back': {
      const agent = needArg(args[0] || values.agent, 'hub back claude');
      const a = await hub().setBack({ agent });
      return emit(a, `${a.name} marked available.`);
    }

    case 'usage': {
      // How much of each AI's usage limit is used, from each AI's own supported source (no model turns).
      const known = USAGE_AGENTS.map((a) => a.agent);
      const only = args.map((a) => a.toLowerCase());
      const unknown = only.filter((a) => !known.includes(a));
      if (unknown.length) throw new HubError(`hub usage knows ${known.join(', ')}; not ${unknown.join(', ')}.`);
      const [rows, seen] = await Promise.all([
        readAllUsage({ now, clock, only, readers: ctx.usageReaders }),
        withTimeout(Promise.resolve().then(() => hub().agents()), 12000).catch(() => null),
      ]);
      for (const r of rows) r.hub = seen ? (seen.find((a) => a.name === r.agent) || { name: r.agent, status: 'never' }) : null;
      const note = seen ? '' : '\n(Couldn\'t reach the hub database, so out/back status isn\'t shown.)';
      if (values.json) return emit(usageJson(rows));
      print(formatUsage(rows, clock()) + note);
      return print(`\n${USAGE_WINDOWS_LABEL}\n` + rows.map((r) => `  ${r.agent} | ${formatUsageWindows(r.usageWindows)}`).join('\n'));
    }

    case 'signin': {
      // AH-0266: each AI's sign-in, as you or (--user) as the AI account through the job wrapper.
      if (values.user !== undefined && !values.user) throw new HubError('--user needs a name, for example  hub signin --user hub-ai');
      const user = values.user || '';
      const rows = await (ctx.signInStatus || signInStatus)({ user, agents: signInAgents(args) });
      return emit(rows, formatSignInStatus(rows, user));
    }

    case 'agents': {
      if (args[0] === 'unattended') {
        const config = readConfig() || {};
        if (args.length === 1) {
          const rows = RUNNER_ORDER.map((agent) => {
            const explicit = config.unattended && typeof config.unattended === 'object' && Object.hasOwn(config.unattended, agent);
            const allowed = isUnattendedAllowed(agent, config);
            return { agent, allowed, default: !explicit };
          });
          return emit(rows, [
            'Hub may start each tool unattended:',
            ...rows.map((r) => `  ${r.agent.padEnd(13)} ${r.allowed ? 'yes' : 'no '}${r.default ? ' (default)' : ''}`),
            'Change:  hub agents unattended <ai> on|off',
          ].join('\n'));
        }
        const aliases = { agy: 'antigravity', gemini: 'antigravity', 'claude-code': 'claude', openai: 'codex' };
        const raw = String(args[1] || '').trim().toLowerCase();
        const agent = aliases[raw] || raw;
        if (!Object.hasOwn(RUNNERS, agent)) {
          throw new HubError(`No runner for ${args[1]}. Choose from ${Object.keys(RUNNERS).join(', ')}.`);
        }
        const want = String(args[2] || '').trim().toLowerCase();
        if (!['on', 'off', 'yes', 'no'].includes(want)) {
          throw new HubError(`Use: hub agents unattended ${agent} on|off`);
        }
        const allowed = want === 'on' || want === 'yes';
        const unattended = { ...(config.unattended && typeof config.unattended === 'object' ? config.unattended : {}), [agent]: allowed };
        writeConfig({ ...config, unattended });
        return emit({ agent, allowed }, allowed
          ? `Hub may start ${agent} unattended: yes.`
          : `Hub may start ${agent} unattended: no (dispatch will skip ${agent}).`);
      }
      if (args[0] === 'order') {
        if (args.length > 1) {
          const names = args.slice(1).map((agent) => agent.trim().toLowerCase());
          const invalid = names.filter((agent) => !Object.hasOwn(RUNNERS, agent));
          if (invalid.length) throw new HubError(`No runner for ${invalid.join(', ')}. Choose from ${Object.keys(RUNNERS).join(', ')}.`);
          const order = await hub().setAgentOrder(names);
          return emit(order, `When an AI runs out of usage, the next one is the first available in this order: ${order.join(' -> ')}`);
        }
        const order = await hub().agentOrder();
        return emit(order, order.length ? `Order: ${order.join(' -> ')}` : 'No order set. Set one, e.g.:  hub agents order claude grok codex antigravity muse');
      }
      const [seen, accounts] = await Promise.all([hub().agents(), hub().agentAccounts()]);
      // every AI tool hub knows about, plus any other agent that has checked in
      const names = [...new Set([...AGENT_PROFILES.map((p) => p.agent), ...seen.map((a) => a.name)])];
      const as = names.map((n) => ({ ...(seen.find((a) => a.name === n) || { name: n, status: 'never' }), ...(accounts[n]?.plan ? { plan: accounts[n].plan } : {}) }));
      const config = readConfig();
      const { caps, errors } = parallelCapSettings(config);
      const local = await runnerAvailability(as, config, ctx.runnerOptions);
      const rows = as.map((a) => ({
        ...withRunnerAvailability(a, local),
        ...(Object.hasOwn(RUNNERS, a.name) && { maxParallel: caps[a.name] }),
      }));
      const warnings = errors.map((warning) => `Warning: ${warning}`);
      if (values.json && warnings.length) (ctx.stderr || process.stderr).write(warnings.join('\n') + '\n');
      const outages = await readOutages(hub());
      const blocked = outageLines(outages, now);
      return emit(rows, [
        ...rows.map((a) => fmtAgent(a, now)), ...(blocked.length ? ['', ...blocked] : []), '', PARALLEL_CAPS_LABEL, ...formatParallelCaps(config), ...warnings,
      ].join('\n'));
    }

    default:
      throw new HubError(`Unknown command "${cmd}". Run hub help.`);
  }
}
