// AH-0252: configurable workflow and pilot settings:
//   1. phases.bySize: phase lists per task size (default empty -> today's phases).
//   2. route.cloudBuild (+ cloudBuildVendors, cloudBuildLabels): track-only cloud-agent builds,
//      no local dispatch (default off).
//   3. review.crossVendor: cross-vendor review stays required (default true) using the builder's
//      recorded vendor on the task.
//   4. review.acceptGithubReview: allow a cross-vendor review on the linked GitHub PR to satisfy
//      the hub review gate when the PR is merged or approved (default off).
//   5. pilot.metrics: record per-task pilot metrics (default off; never scrapes credentials or
//      usage screens).
import { HubError } from './errors.js';
import { DEFAULT_GUARD, scrubText } from './guard.js';
import { toDate } from './time.js';
import { effectiveSteps, nextStep } from './task-workflows.js';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const TRUSTED_REVIEW_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// ---------- vendors ----------

// The vendor is the tool provider, even when the tool can use other vendors' models.
export const KNOWN_VENDORS = Object.freeze(['anthropic', 'openai', 'google', 'xai', 'meta']);

const VENDORS = {
  claude: 'anthropic',
  'claude-cloud': 'anthropic',
  'claude-code': 'anthropic',
  'claude[bot]': 'anthropic',
  codex: 'openai',
  'codex-cloud': 'openai',
  'codex[bot]': 'openai',
  chatgpt: 'openai',
  'chatgpt-codex-connector[bot]': 'openai',
  antigravity: 'google',
  'antigravity-remote': 'google',
  gemini: 'google',
  'gemini-code-assist[bot]': 'google',
  'google-labs-jules[bot]': 'google',
  grok: 'xai',
  'grok-bot': 'xai',
  'grok-cloud': 'xai',
  'grok[bot]': 'xai',
  muse: 'meta',
  'muse[bot]': 'meta',
};

/** Resolves an agent, cloud builder, GitHub bot login, or vendor name to its canonical vendor, or null. */
export function vendorOf(name, customMap = null) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  if (isPlainObject(customMap)) {
    for (const [k, v] of Object.entries(customMap)) {
      if (String(k).trim().toLowerCase() === key && v != null && String(v).trim()) {
        const mapped = String(v).trim().toLowerCase();
        return Object.hasOwn(VENDORS, mapped) ? VENDORS[mapped] : mapped;
      }
    }
  }
  if (Object.hasOwn(VENDORS, key)) return VENDORS[key];
  if (KNOWN_VENDORS.includes(key)) return key;
  return null;
}

/** True when both names resolve to known vendors and those vendors differ. */
export function differentVendor(agent, author, customMap = null) {
  const va = vendorOf(agent, customMap);
  const vb = vendorOf(author, customMap);
  return Boolean(va && vb && va !== vb);
}

// ---------- PR link parsing (shared with src/review-packet.js) ----------

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[#?].*)?$/i;

/** The task's links that are GitHub pull requests: [{ kind, url, repo, number }]. */
export function prLinks(task) {
  return Object.entries(task?.links || {}).flatMap(([kind, url]) => {
    const m = PR_URL.exec(String(url || '').trim());
    return m ? [{ kind, url: String(url).trim(), repo: m[1].toLowerCase(), number: Number(m[2]) }] : [];
  });
}

export function parsePrUrl(url) {
  const m = PR_URL.exec(String(url || '').trim());
  return m ? { url: String(url).trim(), repo: m[1].toLowerCase(), number: Number(m[2]) } : null;
}

// ---------- 1. phases.bySize ----------

export const WORKFLOW_PHASES = Object.freeze(['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy']);
export const DEFAULT_PHASES_BY_SIZE = Object.freeze({});

/** Validates a phases.bySize map. Throws HubError on invalid entries. */
export function validatePhasesBySize(raw, where = 'phases.bySize in ~/.agent-hub/config.json') {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new HubError(`${where} must be an object mapping task sizes to phase lists, e.g. {"small": ["dev", "review"]}.`);
  }
  const bySize = {};
  for (const [rawSize, rawList] of Object.entries(raw)) {
    const size = String(rawSize || '').trim().toLowerCase();
    if (!size) throw new HubError(`${where} cannot contain an empty size name.`);
    if (!Array.isArray(rawList) || !rawList.length) {
      throw new HubError(`${where}.${size} must be a non-empty list of phases (${WORKFLOW_PHASES.join(', ')}).`);
    }
    const list = [];
    for (const item of rawList) {
      const ph = typeof item === 'string' ? item.trim().toLowerCase() : '';
      if (!WORKFLOW_PHASES.includes(ph)) {
        throw new HubError(`${where}.${size} contains unknown phase ${JSON.stringify(item)} (use ${WORKFLOW_PHASES.join(', ')}).`);
      }
      if (!list.includes(ph)) list.push(ph);
    }
    bySize[size] = list;
  }
  return bySize;
}

export function phaseSettings(config) {
  const phases = config?.phases;
  if (phases !== undefined && phases !== null && !isPlainObject(phases)) {
    throw new HubError('The "phases" setting in ~/.agent-hub/config.json must be an object, e.g. { "bySize": { "small": ["dev", "review"] } }.');
  }
  return { bySize: validatePhasesBySize(phases?.bySize) };
}

export function safePhaseSettings(config) {
  try {
    return { ...phaseSettings(config), diagnostic: null };
  } catch (e) {
    return {
      bySize: {},
      diagnostic: {
        path: 'phases.bySize', key: 'phases.bySize', agent: null,
        message: `${e.message} Using default phases.`,
        fix: 'hub config unset phases.bySize',
      },
    };
  }
}

/** Normalized lowercase label strings from a task (handles strings or GitHub { name } objects). */
export function labelNamesOf(task) {
  if (!Array.isArray(task?.labels)) return [];
  const out = [];
  for (const entry of task.labels) {
    const raw = typeof entry === 'string' ? entry : entry?.name;
    const text = String(raw || '').trim().toLowerCase();
    if (text && !out.includes(text)) out.push(text);
  }
  return out;
}

/** Resolves a task's size from task.size or a size:<name> / size: <name> label, or null. */
export function taskSize(task) {
  if (typeof task?.size === 'string' && task.size.trim()) {
    return task.size.trim().toLowerCase();
  }
  for (const label of labelNamesOf(task)) {
    const m = /^size\s*[:=]\s*([a-z0-9._-]+)$/i.exec(label);
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/** Configured phase list for a task's size, or null when no size is set or configured (keep today's phases). */
export function phasesForTask(task, config) {
  const size = taskSize(task);
  if (!size) return null;
  const { bySize } = safePhaseSettings(config);
  return Object.hasOwn(bySize, size) ? [...bySize[size]] : null;
}

/** Starting phase when creating a task: explicit phase wins, else first phase for its size, else fallback ('planning'). */
export function startingPhaseForTask(task, config, fallback = 'planning') {
  if (task?.phase && String(task.phase).trim()) return String(task.phase).trim().toLowerCase();
  // GH-349: a task with its own steps (a workflow) starts at its first step.
  const own = effectiveSteps(task);
  if (own) return own[0] || 'done';
  const list = phasesForTask(task, config);
  return list?.length ? list[0] : fallback;
}

/**
 * Next phase after `currentPhase` passes review.
 * When the task matches a configured phases.bySize entry, advances along that list and moves to 'done'
 * after the final phase. Otherwise keeps today's default behavior (review -> runbook/deploy).
 */
export function nextPhaseForTask(task, currentPhase, config, { skipRunbook = false } = {}) {
  // GH-349: a task with its own steps (a workflow) follows them; settings changed since don't apply.
  // The project's skipRunbook still leaves out a runbook the workflow only runs when the task goes live.
  if (effectiveSteps(task)) {
    const next = nextStep(task, currentPhase);
    if (skipRunbook && next === 'runbook' && (task.steps || []).includes('runbook?')) return nextStep(task, 'runbook');
    return next;
  }
  const list = phasesForTask(task, config);
  if (!list) {
    return currentPhase === 'review' ? (skipRunbook ? 'deploy' : 'runbook') : null;
  }
  const idx = list.indexOf(currentPhase);
  if (idx >= 0) return idx + 1 < list.length ? list[idx + 1] : 'done';
  const curOrder = WORKFLOW_PHASES.indexOf(currentPhase);
  const after = list.find((p) => WORKFLOW_PHASES.indexOf(p) > curOrder);
  return after || 'done';
}

// ---------- 2. route.cloudBuild ----------

export const DEFAULT_CLOUD_BUILD_VENDORS = Object.freeze([
  'claude-cloud',
  'codex-cloud',
  'grok-cloud',
  'antigravity-remote',
]);

export const DEFAULT_CLOUD_BUILD_LABELS = Object.freeze(['cloud-build']);

export const DEFAULT_ROUTE = Object.freeze({
  cloudBuild: false,
  cloudBuildVendors: DEFAULT_CLOUD_BUILD_VENDORS,
  cloudBuildLabels: DEFAULT_CLOUD_BUILD_LABELS,
});

function validateStringList(raw, where, fallback, { allowEmpty = false } = {}) {
  if (raw === undefined || raw === null) return [...fallback];
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new HubError(`${where} must be a list of non-empty names.`);
  }
  const list = [...new Set(raw.map((item) => item.trim().toLowerCase()))];
  if (!allowEmpty && !list.length) {
    throw new HubError(`${where} must contain at least one entry.`);
  }
  return list;
}

/**
 * Validates route.cloudBuild settings. Supports both flat form:
 *   { route: { cloudBuild: true, cloudBuildVendors: [...], cloudBuildLabels: [...] } }
 * and nested object form:
 *   { route: { cloudBuild: { enabled: true, allowedVendors: [...], labels: [...] } } }
 */
export function routeSettings(config) {
  const route = config?.route;
  if (route !== undefined && route !== null && !isPlainObject(route)) {
    throw new HubError('The "route" setting in ~/.agent-hub/config.json must be an object, e.g. { "cloudBuild": false }.');
  }
  let enabled = DEFAULT_ROUTE.cloudBuild;
  let vendorsRaw = route?.cloudBuildVendors;
  let labelsRaw = route?.cloudBuildLabels;
  const cb = route?.cloudBuild;
  if (cb !== undefined && cb !== null) {
    if (typeof cb === 'boolean') {
      enabled = cb;
    } else if (isPlainObject(cb)) {
      if (cb.enabled !== undefined && typeof cb.enabled !== 'boolean') {
        throw new HubError(`route.cloudBuild.enabled in ~/.agent-hub/config.json must be true or false (default false), not ${JSON.stringify(cb.enabled)}.`);
      }
      enabled = cb.enabled ?? false;
      if (cb.allowedVendors !== undefined) vendorsRaw = cb.allowedVendors;
      if (cb.labels !== undefined) labelsRaw = cb.labels;
    } else {
      throw new HubError(`route.cloudBuild in ~/.agent-hub/config.json must be true, false, or an object like {"enabled": true}, not ${JSON.stringify(cb)}.`);
    }
  }
  const cloudBuildVendors = validateStringList(vendorsRaw, 'route.cloudBuildVendors in ~/.agent-hub/config.json', DEFAULT_CLOUD_BUILD_VENDORS);
  const cloudBuildLabels = validateStringList(labelsRaw, 'route.cloudBuildLabels in ~/.agent-hub/config.json', DEFAULT_CLOUD_BUILD_LABELS, { allowEmpty: true });
  return { cloudBuild: enabled, cloudBuildVendors, cloudBuildLabels };
}

export function safeRouteSettings(config) {
  try {
    return { ...routeSettings(config), diagnostic: null };
  } catch (e) {
    return {
      cloudBuild: DEFAULT_ROUTE.cloudBuild,
      cloudBuildVendors: [...DEFAULT_CLOUD_BUILD_VENDORS],
      cloudBuildLabels: [...DEFAULT_CLOUD_BUILD_LABELS],
      diagnostic: {
        path: 'route.cloudBuild', key: 'route.cloudBuild', agent: null,
        message: `${e.message} Using default route.cloudBuild (false).`,
        fix: 'hub config unset route.cloudBuild',
      },
    };
  }
}

function asRoute(configOrRoute) {
  if (configOrRoute && typeof configOrRoute === 'object' && typeof configOrRoute.cloudBuild === 'boolean' && Array.isArray(configOrRoute.cloudBuildVendors)) {
    return configOrRoute;
  }
  return safeRouteSettings(configOrRoute);
}

/**
 * Inspects whether a task is routed to a vendor cloud agent.
 * Off by default when route.cloudBuild is false.
 */
export function cloudBuildInfo(task, configOrRoute) {
  const route = asRoute(configOrRoute);
  if (!route.cloudBuild) {
    return { enabled: false, matched: false, builder: null, vendor: null, allowed: true, reason: null };
  }
  const labels = labelNamesOf(task);
  const routeField = String(task?.route || '').trim().toLowerCase();
  const fieldMatch = routeField === 'cloudbuild' || routeField === 'cloud-build'
    || task?.cloudBuild === true
    || (typeof task?.cloudBuild === 'string' && Boolean(task.cloudBuild.trim()));

  let labelBuilder = null;
  let labelMatch = false;
  const configuredLabels = new Set((route.cloudBuildLabels || DEFAULT_CLOUD_BUILD_LABELS).map((l) => l.toLowerCase()));
  for (const label of labels) {
    if (configuredLabels.has(label) || label === 'route:cloud-build' || label === 'route:cloudbuild') {
      labelMatch = true;
      continue;
    }
    const m = /^cloud-?build\s*[:=]\s*([a-z0-9._-]+)$/i.exec(label);
    if (m) {
      labelMatch = true;
      if (!labelBuilder) labelBuilder = m[1].toLowerCase();
    }
  }

  if (!fieldMatch && !labelMatch) {
    return { enabled: true, matched: false, builder: null, vendor: null, allowed: true, reason: null };
  }

  const rawBuilder = (typeof task?.cloudBuild === 'string' && task.cloudBuild.trim())
    || labelBuilder
    || (typeof task?.builder === 'string' && task.builder.trim())
    || (typeof task?.assignee === 'string' && task.assignee.trim())
    || null;
  const builder = rawBuilder ? rawBuilder.toLowerCase() : null;
  const allowed = !builder || route.cloudBuildVendors.includes(builder);
  const vendor = task?.builderVendor ? (vendorOf(task.builderVendor) || String(task.builderVendor).trim().toLowerCase())
    : (builder ? vendorOf(builder) : null);
  const reason = allowed
    ? `cloud-build task${builder ? ` (${builder})` : ''} (tracked only; no local dispatch)`
    : `cloud-build task uses disallowed builder "${builder}" (allowed: ${route.cloudBuildVendors.join(', ')}); no local dispatch`;
  return { enabled: true, matched: true, builder, vendor, allowed, reason };
}

export function isCloudBuildTask(task, configOrRoute) {
  return cloudBuildInfo(task, configOrRoute).matched;
}

export function cloudBuildSkipReason(task, configOrRoute) {
  const info = cloudBuildInfo(task, configOrRoute);
  return info.matched ? info.reason : null;
}

// ---------- 3 & 4. review.crossVendor & review.acceptGithubReview ----------

export const DEFAULT_REVIEW = Object.freeze({
  crossVendor: true,
  acceptGithubReview: false,
  githubReviewerVendors: Object.freeze({}),
});

export function reviewSettings(config) {
  const review = config?.review;
  if (review !== undefined && review !== null && !isPlainObject(review)) {
    throw new HubError('The "review" setting in ~/.agent-hub/config.json must be an object, e.g. { "crossVendor": true, "acceptGithubReview": false }.');
  }
  const crossVendor = review?.crossVendor ?? DEFAULT_REVIEW.crossVendor;
  if (typeof crossVendor !== 'boolean') {
    throw new HubError(`review.crossVendor in ~/.agent-hub/config.json must be true or false (default true), not ${JSON.stringify(crossVendor)}.`);
  }
  const acceptGithubReview = review?.acceptGithubReview ?? DEFAULT_REVIEW.acceptGithubReview;
  if (typeof acceptGithubReview !== 'boolean') {
    throw new HubError(`review.acceptGithubReview in ~/.agent-hub/config.json must be true or false (default false), not ${JSON.stringify(acceptGithubReview)}.`);
  }
  const rawMap = review?.githubReviewerVendors;
  const githubReviewerVendors = {};
  if (rawMap !== undefined && rawMap !== null) {
    if (!isPlainObject(rawMap)) {
      throw new HubError('review.githubReviewerVendors in ~/.agent-hub/config.json must be an object mapping GitHub logins to vendors or agent names.');
    }
    for (const [login, vendor] of Object.entries(rawMap)) {
      const key = String(login || '').trim().toLowerCase();
      const val = typeof vendor === 'string' ? vendor.trim().toLowerCase() : '';
      if (!key || !val) {
        throw new HubError('review.githubReviewerVendors entries must map non-empty GitHub logins to vendor or agent names.');
      }
      githubReviewerVendors[key] = vendorOf(val) || val;
    }
  }
  return { crossVendor, acceptGithubReview, githubReviewerVendors };
}

export function safeReviewSettings(config) {
  try {
    return { ...reviewSettings(config), diagnostic: null };
  } catch (e) {
    return {
      crossVendor: DEFAULT_REVIEW.crossVendor,
      acceptGithubReview: DEFAULT_REVIEW.acceptGithubReview,
      githubReviewerVendors: {},
      diagnostic: {
        path: 'review', key: 'review.crossVendor', agent: null,
        message: `${e.message} Using default review settings (crossVendor: true, acceptGithubReview: false).`,
        fix: 'hub config unset review.crossVendor',
      },
    };
  }
}

/** The recorded builder agent on a task, falling back to dev work author. */
export function builderOf(task) {
  const raw = task?.builder || task?.workedBy?.dev || (task?.review?.phase === 'dev' ? task.review.author : null) || null;
  return raw ? String(raw).trim().toLowerCase() : null;
}

/** The builder's vendor recorded on the task (or derived from its builder/dev author), or null. */
export function builderVendorOf(task, customMap = null) {
  if (task?.builderVendor && String(task.builderVendor).trim()) {
    const v = String(task.builderVendor).trim().toLowerCase();
    return vendorOf(v, customMap) || v;
  }
  const builder = builderOf(task);
  return builder ? vendorOf(builder, customMap) : null;
}

/**
 * The other companies whose models did a phase's work on `task` (task.workVendors, recorded when an
 * AI's job runs on another company's model, such as Antigravity on its plan's Claude models). The
 * code phases (dev, test, review) share one list under dev.
 */
export function workVendorsOf(task, phase) {
  const key = ['dev', 'test', 'review'].includes(phase) ? 'dev' : phase;
  const list = task?.workVendors?.[key];
  return Array.isArray(list) ? list.map((v) => String(v).trim().toLowerCase()).filter(Boolean) : [];
}

/**
 * Compares builder vendor and reviewer vendor. builderVendors: other companies whose models also did
 * the work (workVendorsOf); the reviewer must be from none of them either.
 */
export function crossVendorCheck({ builder = null, builderVendor = null, builderVendors = [], reviewer = null, reviewerVendor = null, customMap = null }) {
  const norm = (v) => (vendorOf(v, customMap) || String(v).trim().toLowerCase());
  const bVendor = builderVendor ? norm(builderVendor) : vendorOf(builder, customMap);
  const rVendor = reviewerVendor ? norm(reviewerVendor) : vendorOf(reviewer, customMap);
  const authors = [...new Set([bVendor, ...(builderVendors || []).filter(Boolean).map(norm)].filter(Boolean))];
  const same = Boolean(rVendor && authors.includes(rVendor));
  return {
    builderVendor: bVendor,
    builderVendors: authors,
    reviewerVendor: rVendor,
    sameVendor: same,
    differentVendor: Boolean(bVendor && rVendor && !same),
  };
}

/** Resolves the vendor of a GitHub PR review from explicit vendor, login, custom map, or trusted body tag. */
export function githubReviewerVendor(review, { githubReviewerVendors = {} } = {}) {
  if (!review || typeof review !== 'object') return null;
  if (review.vendor && String(review.vendor).trim()) {
    const v = String(review.vendor).trim().toLowerCase();
    return vendorOf(v, githubReviewerVendors) || v;
  }
  const login = review.user?.login || review.by || review.author || null;
  const fromLogin = vendorOf(login, githubReviewerVendors);
  if (fromLogin) return fromLogin;
  // A trusted maintainer/owner posting an AI review through their own GitHub account may tag its vendor.
  if (TRUSTED_REVIEW_ASSOCIATIONS.has(String(review.author_association || '').toUpperCase()) && typeof review.body === 'string') {
    const m = /^\s*(?:Agent|Reviewer|Vendor)\s*:\s*([a-z0-9._-]+)/im.exec(review.body);
    if (m) return vendorOf(m[1], githubReviewerVendors);
  }
  return null;
}

function summarizePrReviewStats(reviews = [], reviewCfg = DEFAULT_REVIEW) {
  let reviewRounds = 0;
  const rejectionReasons = [];
  for (const rev of reviews) {
    if (!rev || typeof rev !== 'object') continue;
    const state = String(rev.state || '').trim().toUpperCase();
    if (!['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED'].includes(state)) continue;
    reviewRounds += 1;
    if (state === 'CHANGES_REQUESTED') {
      const by = String(rev.user?.login || rev.by || 'github-reviewer').trim();
      const reason = scrubText(String(rev.body || 'changes requested on GitHub PR').trim().slice(0, 500), DEFAULT_GUARD);
      rejectionReasons.push({
        phase: 'dev',
        by,
        vendor: githubReviewerVendor(rev, reviewCfg),
        verdict: 'changes_requested',
        reason,
        at: rev.submitted_at || rev.at || null,
      });
    }
  }
  return { reviewRounds, rejectionReasons };
}

/**
 * Evaluates whether a cross-vendor review posted on the task's linked GitHub PR satisfies the hub
 * review gate. Counts ONLY when:
 *   - review.acceptGithubReview is true,
 *   - the PR matches a linked GitHub PR on the task,
 *   - the builder's vendor is recorded/known on the task,
 *   - a reviewer's vendor is known and differs from the builder's vendor,
 *   - that reviewer's latest review is not CHANGES_REQUESTED or DISMISSED,
 *   - no cross-vendor reviewer currently has an unresolved CHANGES_REQUESTED review,
 *   - the review's commit_id matches the PR head commit being gated, and
 *   - the PR is merged or approved (by that cross-vendor reviewer).
 */
export function evaluateGithubPrReview({ task, pr, reviews = [], config = null }) {
  const reviewCfg = safeReviewSettings(config);
  const stats = summarizePrReviewStats(reviews, reviewCfg);
  if (!reviewCfg.acceptGithubReview) {
    return { accepted: false, reason: 'review.acceptGithubReview is off', review: null, stats };
  }
  const linked = prLinks(task);
  if (!linked.length) {
    return { accepted: false, reason: 'task has no linked GitHub PR', review: null, stats };
  }
  const prUrl = pr?.html_url || pr?.url || null;
  const parsedPr = prUrl ? parsePrUrl(prUrl) : null;
  const matchingLink = parsedPr
    ? linked.find((l) => l.repo === parsedPr.repo && l.number === parsedPr.number)
    : (pr?.repo && pr?.number
      ? linked.find((l) => l.repo === String(pr.repo).toLowerCase() && l.number === Number(pr.number))
      : linked[0]);
  if (!matchingLink) {
    return { accepted: false, reason: 'PR does not match a GitHub PR linked on the task', review: null, stats };
  }
  const bVendor = builderVendorOf(task, reviewCfg.githubReviewerVendors);
  if (!bVendor) {
    return { accepted: false, reason: 'builder vendor is not recorded on the task', review: null, stats };
  }
  // Every company whose models wrote the code (an AI on another company's model adds that one).
  const codeVendors = new Set([bVendor, ...workVendorsOf(task, 'dev').map((v) => vendorOf(v, reviewCfg.githubReviewerVendors) || v)]);

  const merged = Boolean(pr?.merged || pr?.merged_at);
  const headSha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim() : '';
  const normalizedHead = headSha.toLowerCase();
  const matchesHead = (rev) => {
    if (!normalizedHead) return false;
    const commit = typeof rev?.commit_id === 'string' ? rev.commit_id.trim() : '';
    return Boolean(commit && commit.toLowerCase() === normalizedHead);
  };
  const ordered = [...reviews].filter((r) => r && typeof r === 'object').sort((a, b) => {
    const ta = Date.parse(a.submitted_at || a.at || '') || 0;
    const tb = Date.parse(b.submitted_at || b.at || '') || 0;
    return ta - tb;
  });

  // Track each reviewer's latest decisive review (APPROVED / CHANGES_REQUESTED / DISMISSED)
  // and latest COMMENTED review (plus latest current-head COMMENTED after the latest decisive
  // review); ignore unsubmitted PENDING reviews.
  const byReviewer = new Map();
  for (const rev of ordered) {
    const login = String(rev.user?.login || rev.by || rev.author || '').trim().toLowerCase();
    if (!login) continue;
    const state = String(rev.state || '').trim().toUpperCase();
    if (!['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'COMMENTED'].includes(state)) continue;
    const vendor = githubReviewerVendor(rev, reviewCfg);
    const entry = byReviewer.get(login) || { login, vendor: null, decisive: null, commented: null, headCommented: null };
    if (vendor) entry.vendor = vendor;
    if (state === 'COMMENTED') {
      const commented = { rev, state, vendor };
      entry.commented = commented;
      if (matchesHead(rev)) entry.headCommented = commented;
    } else {
      entry.decisive = { rev, state, vendor };
      entry.headCommented = null;
    }
    byReviewer.set(login, entry);
  }

  let sawSameVendor = false;
  let sawUnapproved = false;
  let sawRejected = false;
  let sawChangesRequested = false;
  let sawOutdatedCommit = false;
  let sawMissingHead = false;
  let qualifyingReview = null;

  for (const entry of byReviewer.values()) {
    // Keep decisive rejections (CHANGES_REQUESTED / DISMISSED), but on a merged PR let a
    // current-head COMMENTED review qualify when the reviewer's earlier approval is outdated.
    const fallbackCommented = merged
      && entry.decisive?.state === 'APPROVED'
      && headSha
      && !matchesHead(entry.decisive.rev)
      && entry.headCommented
      ? entry.headCommented
      : null;
    const chosen = fallbackCommented || entry.decisive || entry.headCommented || entry.commented;
    if (!chosen) continue;
    const { rev, state } = chosen;
    const vendor = chosen.vendor || entry.vendor;
    if (!vendor) continue;
    if (codeVendors.has(vendor)) {
      sawSameVendor = true;
      continue;
    }
    if (state === 'CHANGES_REQUESTED') {
      sawChangesRequested = true;
      sawRejected = true;
      continue;
    }
    if (state === 'DISMISSED') {
      sawRejected = true;
      continue;
    }
    const approved = state === 'APPROVED';
    if (!approved && !merged) {
      sawUnapproved = true;
      continue;
    }
    if (approved || (merged && state === 'COMMENTED')) {
      if (!headSha) {
        sawMissingHead = true;
        continue;
      }
      const reviewCommit = typeof rev.commit_id === 'string' ? rev.commit_id.trim() : '';
      if (!reviewCommit || reviewCommit.toLowerCase() !== normalizedHead) {
        sawOutdatedCommit = true;
        continue;
      }
      if (!qualifyingReview || (approved && !qualifyingReview.approved)) {
        qualifyingReview = {
          pr: matchingLink.url,
          by: rev.user?.login || rev.by || entry.login,
          vendor,
          state,
          approved,
          merged,
          commit: reviewCommit,
          at: rev.submitted_at || pr?.merged_at || null,
        };
      }
    }
  }

  if (qualifyingReview && !sawChangesRequested) {
    return {
      accepted: true,
      reason: null,
      review: qualifyingReview,
      stats,
    };
  }

  const reason = sawRejected
    ? 'cross-vendor GitHub PR review requested changes or was dismissed'
    : sawOutdatedCommit
      ? 'cross-vendor GitHub PR review commit does not match the current PR head'
      : sawMissingHead
        ? 'GitHub PR head commit is missing'
        : sawUnapproved
          ? 'cross-vendor GitHub PR review found, but PR is neither merged nor approved'
          : sawSameVendor
            ? `GitHub PR review is from the same vendor (${[...codeVendors].join(', ')}) as the builder`
            : 'no qualifying cross-vendor GitHub PR review found';
  return { accepted: false, reason, review: null, stats };
}

/**
 * Pure check used by gateFor(): true when review.acceptGithubReview is enabled and the task holds
 * a recorded cross-vendor GitHub PR review for its linked PR (approved or merged, different vendor,
 * bound to a reviewed commit).
 */
export function githubReviewSatisfiesGate(task, config = null) {
  const reviewCfg = safeReviewSettings(config);
  if (!reviewCfg.acceptGithubReview) return false;
  const linked = prLinks(task);
  if (!linked.length) return false;
  const ghRev = task?.githubReview;
  if (!isPlainObject(ghRev)) return false;
  if (typeof ghRev.commit !== 'string' || !ghRev.commit.trim()) return false;
  if (ghRev.pr) {
    const parsed = parsePrUrl(ghRev.pr);
    const matches = parsed
      ? linked.some((l) => l.repo === parsed.repo && l.number === parsed.number)
      : linked.some((l) => l.url === ghRev.pr);
    if (!matches) return false;
  }
  const state = String(ghRev.state || '').trim().toUpperCase();
  if (state === 'CHANGES_REQUESTED' || state === 'DISMISSED') return false;
  if (!ghRev.approved && !ghRev.merged) return false;
  const check = crossVendorCheck({
    builder: builderOf(task),
    builderVendor: task.builderVendor,
    builderVendors: workVendorsOf(task, 'dev'),
    reviewer: ghRev.by,
    reviewerVendor: ghRev.vendor,
    customMap: reviewCfg.githubReviewerVendors,
  });
  return check.differentVendor;
}

// ---------- 5. pilot.metrics ----------

export const DEFAULT_PILOT = Object.freeze({ metrics: false });

export function pilotSettings(config) {
  const pilot = config?.pilot;
  if (pilot !== undefined && pilot !== null && !isPlainObject(pilot)) {
    throw new HubError('The "pilot" setting in ~/.agent-hub/config.json must be an object, e.g. { "metrics": false }.');
  }
  const metrics = pilot?.metrics ?? DEFAULT_PILOT.metrics;
  if (typeof metrics !== 'boolean') {
    throw new HubError(`pilot.metrics in ~/.agent-hub/config.json must be true or false (default false), not ${JSON.stringify(metrics)}.`);
  }
  return { metrics };
}

export function safePilotSettings(config) {
  try {
    return { ...pilotSettings(config), diagnostic: null };
  } catch (e) {
    return {
      metrics: DEFAULT_PILOT.metrics,
      diagnostic: {
        path: 'pilot.metrics', key: 'pilot.metrics', agent: null,
        message: `${e.message} Using default pilot.metrics (false).`,
        fix: 'hub config unset pilot.metrics',
      },
    };
  }
}

const FAILING_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required']);
const FAILING_STATUS_STATES = new Set(['failure', 'error']);

/** Counts failed CI checks from standard GitHub check runs and commit statuses (never scrapes screens or credentials). */
export function countCiFailures(checkRuns = [], statuses = []) {
  let count = 0;
  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    if (FAILING_CHECK_CONCLUSIONS.has(String(run?.conclusion || '').toLowerCase())) count += 1;
  }
  for (const status of Array.isArray(statuses) ? statuses : []) {
    if (FAILING_STATUS_STATES.has(String(status?.state || '').toLowerCase())) count += 1;
  }
  return count;
}

function isoString(value) {
  if (!value) return null;
  const d = toDate(value);
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
}

/** Initial per-task pilot metrics record, or null when pilot.metrics is off. */
export function emptyTaskMetrics(task, { now = new Date(), config = null } = {}) {
  if (!safePilotSettings(config).metrics) return null;
  const startedAt = isoString(task?.claimedAt) || isoString(task?.createdAt) || isoString(now);
  const phase = task?.phase || (task?.status === 'done' ? 'done' : 'dev');
  const prLink = prLinks(task)[0]?.url || (typeof task?.links?.pr === 'string' ? task.links.pr : null);
  return {
    startedAt,
    mergedAt: null,
    startToMergeMs: null,
    reviewRounds: 0,
    rejectionReasons: [],
    builder: builderOf(task),
    builderVendor: builderVendorOf(task),
    reviewer: task?.lastReview?.by || task?.githubReview?.by || null,
    reviewerVendor: task?.githubReview?.vendor || (task?.lastReview?.by ? vendorOf(task.lastReview.by) : null),
    phasesUsed: phase ? [phase] : [],
    prLink,
    ciFailures: 0,
    followUpTasks: [],
  };
}

function rejectionKey(r) {
  return `${r.phase || ''}|${r.by || ''}|${r.verdict || ''}|${r.reason || ''}|${r.at || ''}`;
}

/**
 * Returns the updated per-task pilot metrics object, or null when pilot.metrics is off.
 * Records only task/PR workflow metadata: start-to-merge time, review rounds and rejection reasons,
 * builder, reviewer, phases used, PR link, CI failures, and follow-up tasks filed.
 */
export function recordTaskMetrics(task, patch = {}, { config = null, now = new Date() } = {}) {
  if (!safePilotSettings(config).metrics) return null;
  const base = isPlainObject(task?.metrics) ? { ...task.metrics } : emptyTaskMetrics(task, { now, config });
  const startedAt = isoString(base.startedAt) || isoString(patch.startedAt) || isoString(task?.claimedAt) || isoString(task?.createdAt) || isoString(now);
  const mergedAt = isoString(patch.mergedAt) || isoString(base.mergedAt) || null;
  let startToMergeMs = base.startToMergeMs ?? null;
  if (startedAt && mergedAt) {
    const diff = Date.parse(mergedAt) - Date.parse(startedAt);
    if (Number.isFinite(diff) && diff >= 0) startToMergeMs = diff;
  }

  let reviewRounds = Number.isInteger(base.reviewRounds) ? base.reviewRounds : 0;
  if (Number.isInteger(patch.addReviewRounds) && patch.addReviewRounds > 0) reviewRounds += patch.addReviewRounds;
  if (Number.isInteger(patch.reviewRounds) && patch.reviewRounds > reviewRounds) reviewRounds = patch.reviewRounds;

  const rejections = Array.isArray(base.rejectionReasons) ? [...base.rejectionReasons] : [];
  const seenRejections = new Set(rejections.map(rejectionKey));
  const incomingRejections = [
    ...(patch.rejectionReason ? [patch.rejectionReason] : []),
    ...(Array.isArray(patch.rejectionReasons) ? patch.rejectionReasons : []),
  ];
  for (const item of incomingRejections) {
    const entry = typeof item === 'string'
      ? { reason: scrubText(item.trim(), DEFAULT_GUARD), at: isoString(now) }
      : {
          ...(item.phase ? { phase: item.phase } : {}),
          ...(item.by ? { by: item.by } : {}),
          ...(item.vendor ? { vendor: item.vendor } : {}),
          ...(item.verdict ? { verdict: item.verdict } : {}),
          reason: scrubText(String(item.reason || '').trim(), DEFAULT_GUARD),
          at: isoString(item.at) || isoString(now),
        };
    if (!entry.reason) continue;
    const key = rejectionKey(entry);
    if (!seenRejections.has(key)) {
      seenRejections.add(key);
      rejections.push(entry);
    }
  }

  const builder = patch.builder ? String(patch.builder).trim().toLowerCase() : (base.builder || builderOf(task));
  const builderVendor = patch.builderVendor
    ? (vendorOf(patch.builderVendor) || String(patch.builderVendor).trim().toLowerCase())
    : (base.builderVendor || builderVendorOf({ ...task, builder }));

  const reviewer = patch.reviewer ? String(patch.reviewer).trim() : (base.reviewer || null);
  const reviewerVendor = patch.reviewerVendor
    ? (vendorOf(patch.reviewerVendor) || String(patch.reviewerVendor).trim().toLowerCase())
    : (patch.reviewer ? (vendorOf(patch.reviewer) || base.reviewerVendor || null) : (base.reviewerVendor || null));

  const phasesUsed = Array.isArray(base.phasesUsed) ? [...base.phasesUsed] : [];
  for (const p of [...(patch.phase ? [patch.phase] : []), ...(Array.isArray(patch.phases) ? patch.phases : [])]) {
    const ph = String(p || '').trim().toLowerCase();
    if (ph && !phasesUsed.includes(ph)) phasesUsed.push(ph);
  }

  const prLink = patch.prLink || base.prLink || prLinks(task)[0]?.url || (typeof task?.links?.pr === 'string' ? task.links.pr : null);

  let ciFailures = Number.isInteger(base.ciFailures) ? base.ciFailures : 0;
  if (Number.isInteger(patch.ciFailures) && patch.ciFailures >= 0) ciFailures = patch.ciFailures;
  else if (Number.isInteger(patch.addCiFailures) && patch.addCiFailures > 0) ciFailures += patch.addCiFailures;

  const followUpTasks = Array.isArray(base.followUpTasks) ? [...base.followUpTasks] : [];
  for (const id of [...(patch.followUpTask ? [patch.followUpTask] : []), ...(Array.isArray(patch.followUpTasks) ? patch.followUpTasks : [])]) {
    const normalized = String(id || '').trim().toUpperCase();
    if (normalized && !followUpTasks.includes(normalized)) followUpTasks.push(normalized);
  }

  return {
    startedAt,
    mergedAt,
    startToMergeMs,
    reviewRounds,
    rejectionReasons: rejections,
    builder,
    builderVendor,
    reviewer,
    reviewerVendor,
    phasesUsed,
    prLink,
    ciFailures,
    followUpTasks,
  };
}
