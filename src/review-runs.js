import { HubError } from './errors.js';

/**
 * GH-355 (AH-0281): no wasted or repeated runs.
 *   1. Check linked GitHub pull requests right before starting a review job: drop reviews when the
 *      PR was merged or closed, re-queue when new commits arrived, and never review the same commit twice.
 *   2. Mark a review done only once its verdict is saved in the hub and, where it posts to a GitHub
 *      PR, the comment is confirmed on the PR; retry once with the same AI on early exit or post failure.
 *   3. Resume GitHub sync loops from saved item bookmarks instead of a fixed or local-clock time window.
 */

export const DEFAULT_CHECK_PR_BEFORE_START = true;
export const DEFAULT_POST_REVIEW_TO_PR = true;
export const DEFAULT_REVIEW_RETRIES = 1;
export const MIN_REVIEW_RETRIES = 0;
export const MAX_REVIEW_RETRIES = 5;
/** How long an in-flight GitHub PR comment post holds the task before a background pass retries it. */
export const POSTING_LOCK_MS = 2 * 60_000;
/** Prefix used when buildReviewPacket detects the PR head moved mid-copy so dispatch re-queues it. */
export const HEAD_MOVED_PREFIX = 'PR head moved during copy';

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const PR_URL_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[#?].*)?$/i;
const EVENT_MARKER = '<!-- agent-hub:event -->';
const taskMarker = (id) => `<!-- agent-hub:task=${id} -->`;

function parseRepo(s) {
  const t = String(s || '').trim().replace(/\.git$/, '');
  let m = t.match(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+)\/?$/i);
  if (m) return `${m[1]}/${m[2]}`;
  m = t.match(/^([\w.-]+)\/([\w.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

function parseBool(key, defaultVal, rawValue) {
  if (typeof rawValue === 'boolean') return rawValue;
  if (typeof rawValue === 'string') {
    const s = rawValue.trim().toLowerCase();
    if (s === 'true' || s === 'on') return true;
    if (s === 'false' || s === 'off') return false;
  }
  throw new HubError(`${key} must be true or false (default ${defaultVal}), not ${JSON.stringify(rawValue)}.`);
}

function parseRetries(rawValue) {
  let n = rawValue;
  if (typeof rawValue === 'string' && /^-?\d+$/.test(rawValue.trim())) n = Number(rawValue.trim());
  if (!Number.isInteger(n) || n < MIN_REVIEW_RETRIES || n > MAX_REVIEW_RETRIES) {
    throw new HubError(`review.retries must be a whole number from ${MIN_REVIEW_RETRIES} to ${MAX_REVIEW_RETRIES} (default ${DEFAULT_REVIEW_RETRIES}), not ${JSON.stringify(rawValue)}.`);
  }
  return n;
}

/** Parses one shared review.* setting for GH-355 (checkPrBeforeStart, postToPr, retries). */
export function parseReviewRunSetting(name, rawValue) {
  if (name === 'checkPrBeforeStart') return parseBool('review.checkPrBeforeStart', DEFAULT_CHECK_PR_BEFORE_START, rawValue);
  if (name === 'postToPr') return parseBool('review.postToPr', DEFAULT_POST_REVIEW_TO_PR, rawValue);
  if (name === 'retries') return parseRetries(rawValue);
  throw new HubError(`Unknown shared review setting "review.${name}".`);
}

/**
 * Effective number of retries for an interrupted or unposted review job by the same AI.
 * Explicit `review.retries` wins; otherwise falls back to legacy `maxRetries` in config.json if set,
 * else DEFAULT_REVIEW_RETRIES (1).
 */
export function effectiveReviewRetries(config) {
  const raw = isPlainObject(config?.review) ? config.review.retries : undefined;
  if (raw !== undefined && raw !== null) {
    try {
      return parseRetries(raw);
    } catch {
      // fall through to default
    }
  }
  if (Number.isSafeInteger(config?.maxRetries) && config.maxRetries >= MIN_REVIEW_RETRIES) {
    return Math.min(config.maxRetries, MAX_REVIEW_RETRIES);
  }
  return DEFAULT_REVIEW_RETRIES;
}

/** Safe reader for GH-355 review settings (used by dispatch, CLI, store and settings listing). */
export function reviewRunSettings(config) {
  const section = isPlainObject(config?.review) ? config.review : null;
  const diagnostics = [];
  let checkPrBeforeStart = DEFAULT_CHECK_PR_BEFORE_START;
  let postToPr = DEFAULT_POST_REVIEW_TO_PR;
  let retries = effectiveReviewRetries(config);

  if (section?.checkPrBeforeStart !== undefined && section?.checkPrBeforeStart !== null) {
    try {
      checkPrBeforeStart = parseBool('review.checkPrBeforeStart', DEFAULT_CHECK_PR_BEFORE_START, section.checkPrBeforeStart);
    } catch (e) {
      diagnostics.push({ path: 'review.checkPrBeforeStart', key: 'review.checkPrBeforeStart', agent: null, message: `${e.message} Using the default (${DEFAULT_CHECK_PR_BEFORE_START}).`, fix: 'hub config unset review.checkPrBeforeStart' });
    }
  }
  if (section?.postToPr !== undefined && section?.postToPr !== null) {
    try {
      postToPr = parseBool('review.postToPr', DEFAULT_POST_REVIEW_TO_PR, section.postToPr);
    } catch (e) {
      diagnostics.push({ path: 'review.postToPr', key: 'review.postToPr', agent: null, message: `${e.message} Using the default (${DEFAULT_POST_REVIEW_TO_PR}).`, fix: 'hub config unset review.postToPr' });
    }
  }
  if (section?.retries !== undefined && section?.retries !== null) {
    try {
      retries = parseRetries(section.retries);
    } catch (e) {
      retries = DEFAULT_REVIEW_RETRIES;
      diagnostics.push({ path: 'review.retries', key: 'review.retries', agent: null, message: `${e.message} Using the default (${DEFAULT_REVIEW_RETRIES}).`, fix: 'hub config unset review.retries' });
    }
  }
  return { checkPrBeforeStart, postToPr, retries, diagnostics };
}

/** Extracts GitHub PR links from a task: [{ kind, url, repo, number }]. */
export function taskPrLinks(task) {
  return Object.entries(task?.links || {}).flatMap(([kind, url]) => {
    const m = PR_URL_RE.exec(String(url || '').trim());
    return m ? [{ kind, url: String(url).trim(), repo: m[1].toLowerCase(), number: Number(m[2]) }] : [];
  });
}

/** Allowed GitHub repositories for a task's PR checks and PR review comments. */
export function allowedPrRepos({ configuredRepos = null, projectRepo = null, originUrl = '' } = {}) {
  if (Array.isArray(configuredRepos) && configuredRepos.length) {
    return [...new Set(configuredRepos.map((r) => parseRepo(r)?.toLowerCase()).filter(Boolean))];
  }
  if (projectRepo) {
    const parsed = parseRepo(projectRepo);
    if (parsed) return [parsed.toLowerCase()];
  }
  const fromOrigin = parseRepo(String(originUrl || '').trim());
  return fromOrigin ? [fromOrigin.toLowerCase()] : [];
}

/** Maps PR URL -> queued head SHA from task.reviewQueue (or task.ci when matching the linked PRs). */
export function queuedShaMap(task, links = taskPrLinks(task)) {
  const map = new Map();
  if (Array.isArray(task?.reviewQueue?.prs)) {
    for (const entry of task.reviewQueue.prs) {
      if (entry?.url && typeof entry.sha === 'string' && entry.sha.trim()) {
        map.set(String(entry.url).trim(), entry.sha.trim());
      }
    }
  }
  if (!map.size && task?.ci?.pr && task?.ci?.sha && links.length) {
    const ciUrls = String(task.ci.pr).trim().split(/\s+/).filter(Boolean);
    const ciShas = String(task.ci.sha).trim().split(',').map((s) => s.trim()).filter(Boolean);
    if (ciUrls.length === ciShas.length) {
      for (let i = 0; i < ciUrls.length; i++) map.set(ciUrls[i], ciShas[i]);
    }
  }
  return map;
}

/**
 * Checks a task's linked GitHub PRs right before a review job begins (or before posting a pending verdict):
 *   - closed (not merged) -> { outcome: 'drop', state: 'closed', ... }   (code reviews only)
 *   - merged              -> { outcome: 'drop', state: 'merged', ... }   (code reviews only)
 *   - head SHA moved      -> { outcome: 'requeue', prs, changed, reason }
 *   - already reviewed    -> { outcome: 'already-reviewed', state: 'already-reviewed', ... }
 *   - still open & ready  -> { outcome: 'ok', prs, prefetched }
 */
export async function inspectReviewPrs({ gh, task, allowedRepos = [], work = 'dev', expectedSha = null }) {
  const links = taskPrLinks(task);
  const allowed = new Set((allowedRepos || []).map((r) => String(r).toLowerCase()));
  const targets = links.filter((l) => allowed.has(l.repo));
  if (!targets.length) return { outcome: 'no-allowed-repo', prs: [], prefetched: new Map() };

  const queued = queuedShaMap(task, targets);
  if (expectedSha && targets.length) {
    const parts = String(expectedSha).split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === targets.length) {
      for (let i = 0; i < targets.length; i++) queued.set(targets[i].url, parts[i]);
    }
  }

  const fetched = [];
  const prefetched = new Map();
  for (const link of targets) {
    const pr = gh.pullRequest
      ? await gh.pullRequest(link.repo, link.number)
      : await gh.api('GET', `repos/${link.repo}/pulls/${link.number}`);
    const merged = Boolean(pr?.merged || pr?.merged_at);
    const state = String(pr?.state || 'open').toLowerCase();
    const sha = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim() : '';
    fetched.push({ ...link, merged, state, sha, pr });
    prefetched.set(`${link.repo}#${link.number}`, pr);
  }

  // Codex review of PR 387: a merged or closed pull request makes only a code review pointless.
  // Reviews of other phases (runbook, deploy) check work that comes after the merge, so they still run.
  const codeReview = work === 'dev';
  const closedUnmerged = codeReview ? fetched.find((p) => !p.merged && p.state === 'closed') : null;
  if (closedUnmerged) {
    return {
      outcome: 'drop',
      state: 'closed',
      pr: closedUnmerged.url,
      repo: closedUnmerged.repo,
      number: closedUnmerged.number,
      sha: closedUnmerged.sha || null,
      reason: `review dropped: pull request ${closedUnmerged.repo}#${closedUnmerged.number} was closed`,
    };
  }

  if (codeReview && fetched.every((p) => p.merged)) {
    const first = fetched[0];
    return {
      outcome: 'drop',
      state: 'merged',
      pr: first.url,
      repo: first.repo,
      number: first.number,
      sha: first.sha || null,
      reason: `review dropped: pull request ${first.repo}#${first.number} was already merged`,
    };
  }

  const openPrs = fetched.filter((p) => !p.merged).map(({ url, repo, number, sha }) => ({ url, repo, number, sha }));
  for (const p of openPrs) {
    const qSha = queued.get(p.url);
    if (qSha && p.sha && qSha.toLowerCase() !== p.sha.toLowerCase()) {
      return {
        outcome: 'requeue',
        prs: openPrs,
        changed: { pr: p.url, repo: p.repo, number: p.number, fromSha: qSha, toSha: p.sha },
        reason: `review re-queued for new commit ${p.sha.slice(0, 7)} on ${p.repo}#${p.number} (was queued for ${qSha.slice(0, 7)})`,
      };
    }
  }

  const commitKey = openPrs.map((p) => p.sha.toLowerCase()).filter(Boolean).join(',');
  const already = commitKey ? task?.reviewedCommits?.[work]?.[commitKey] : null;
  if (already) {
    const first = openPrs[0];
    const shortShas = commitKey.split(',').map((s) => s.slice(0, 7)).join(', ');
    return {
      outcome: 'already-reviewed',
      state: 'already-reviewed',
      pr: first.url,
      repo: first.repo,
      number: first.number,
      sha: commitKey,
      previous: already,
      reason: `review dropped: commit ${shortShas} on ${first.repo}#${first.number} was already reviewed by ${already.by} (${String(already.verdict || '').toUpperCase()})`,
    };
  }

  return { outcome: 'ok', prs: openPrs, prefetched };
}

// ---------- 2. Post-confirmed PR review comments ----------

/** Hidden marker matching src/guard.js (`<!-- agent-hub:[\w=-]+ -->`) for idempotent PR review posts. */
// Codex review of PR 387: the reviewed phase is always part of the marker, so a later review of
// another phase at the same commit by the same AI is never mistaken for an earlier one.
export function reviewPrMarker(taskId, agent, work, sha = '') {
  const clean = (s) => String(s || '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return `<!-- agent-hub:review=${[taskId, agent, work || 'review', sha].map(clean).filter(Boolean).join('-')} -->`;
}

export function formatPrReviewComment({ taskId, work, verdict, by, note = '', sha = null }) {
  const label = { pass: 'PASS', changes: 'PASS WITH CHANGES', fail: 'FAIL' }[verdict] || String(verdict || '').toUpperCase();
  const shaText = sha ? String(sha).split(',').filter(Boolean).map((s) => s.slice(0, 12)).join(', ') : '';
  const marker = reviewPrMarker(taskId, by, work, shaText);
  return {
    marker,
    body: [
      `**Agent Hub review (${work}):** **${label}** by **${by}**${shaText ? ` at \`${shaText}\`` : ''}`,
      ...(String(note || '').trim() ? ['', String(note).trim()] : []),
      '',
      taskMarker(taskId),
      marker,
      EVENT_MARKER,
    ].join('\n'),
  };
}

/**
 * Posts a staged review verdict comment to each target PR not yet marked posted.
 * Before each post, checks existing PR comments for the deterministic marker so a lost response or an
 * interrupted earlier pass never posts a duplicate comment. Attaches partial progress (`err.prs`) on failure.
 */
export async function postPendingReviewToPrs(gh, taskId, pending) {
  const { marker, body } = formatPrReviewComment({
    taskId,
    work: pending.work || 'dev',
    verdict: pending.verdict,
    by: pending.by,
    note: pending.note || '',
    sha: pending.sha || null,
  });
  const updated = (pending.prs || []).map((p) => ({ ...p }));
  for (let i = 0; i < updated.length; i++) {
    const target = updated[i];
    if (target.posted) continue;
    try {
      // Codex review of PR 386: always look for the marker first. A pass that posted but stopped
      // before recording it leaves attempts at 0, so checking only on retries could post twice.
      {
        const existing = gh.commentsSince
          ? await gh.commentsSince(target.repo, target.number, null)
          : (gh.list ? await gh.list(`repos/${target.repo}/issues/${target.number}/comments?per_page=100`) : []);
        const found = Array.isArray(existing) ? existing.find((c) => String(c?.body || '').includes(marker)) : null;
        if (found) {
          updated[i] = { ...target, posted: true, ...(found.id ? { commentId: found.id } : {}) };
          continue;
        }
      }
      const res = gh.comment
        ? await gh.comment(target.repo, target.number, body)
        : await gh.api('POST', `repos/${target.repo}/issues/${target.number}/comments`, { body });
      updated[i] = { ...target, posted: true, ...(res?.id ? { commentId: res.id } : {}) };
    } catch (e) {
      e.prs = updated;
      throw e;
    }
  }
  return updated;
}

/** True when a task's pendingReviewPost is actively mid-HTTP-post (within POSTING_LOCK_MS). */
export function isReviewPostingLive(pending, now = new Date()) {
  if (!pending?.postingAt) return false;
  const at = pending.postingAt instanceof Date ? pending.postingAt.getTime()
    : (typeof pending.postingAt?.toDate === 'function' ? pending.postingAt.toDate().getTime() : Date.parse(pending.postingAt));
  if (!Number.isFinite(at)) return false;
  const elapsed = now.getTime() - at;
  return elapsed >= 0 && elapsed < POSTING_LOCK_MS;
}

// ---------- 3. Saved bookmarks for GitHub sync loops ----------

function labelsFingerprint(labels) {
  if (!Array.isArray(labels)) return '';
  return labels.map((l) => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase()).filter(Boolean).sort().join(',');
}

/** Fingerprint of an issue's sync-relevant fields at its `updated_at` timestamp. */
export function issueFingerprint(issue) {
  return [
    String(issue?.updated_at || ''),
    String(issue?.state || ''),
    String(issue?.state_reason || ''),
    String(Number(issue?.comments) || 0),
    labelsFingerprint(issue?.labels),
  ].join('|');
}

/**
 * Filters GitHub issues returned from `gh.issuesSince(repo, bookmarkSince)` so items already
 * recorded at the saved bookmark timestamp (and unchanged) are skipped without repeating work,
 * while any newer or changed item is processed in ascending `(updated_at, number)` order.
 */
export function filterIssuesFromBookmark(issues, bookmark) {
  const ordered = [...(issues || [])].sort((a, b) => {
    const ta = String(a?.updated_at || '');
    const tb = String(b?.updated_at || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return (Number(a?.number) || 0) - (Number(b?.number) || 0);
  });
  if (!bookmark || typeof bookmark !== 'object' || !bookmark.updatedAt) return ordered;
  const atTs = isPlainObject(bookmark.atTimestamp) ? bookmark.atTimestamp : {};
  return ordered.filter((issue) => {
    const updated = String(issue?.updated_at || '');
    if (!updated) return true;
    if (updated < bookmark.updatedAt) return false;
    if (updated > bookmark.updatedAt) return true;
    return atTs[String(issue.number)] !== issueFingerprint(issue);
  });
}

/** Advances the saved issue sync bookmark after an issue and its comments have been handled. */
export function advanceIssueBookmark(bookmark, issue) {
  const cur = isPlainObject(bookmark) ? bookmark : {};
  const updated = String(issue?.updated_at || '');
  const num = Number(issue?.number) || 0;
  const fp = issueFingerprint(issue);
  if (!updated) {
    return { ...cur, lastNumber: Math.max(Number(cur.lastNumber) || 0, num) };
  }
  if (!cur.updatedAt || updated > cur.updatedAt) {
    return { updatedAt: updated, lastNumber: num, atTimestamp: { [String(num)]: fp } };
  }
  if (updated === cur.updatedAt) {
    return {
      updatedAt: cur.updatedAt,
      lastNumber: Math.max(Number(cur.lastNumber) || 0, num),
      atTimestamp: { ...(isPlainObject(cur.atTimestamp) ? cur.atTimestamp : {}), [String(num)]: fp },
    };
  }
  return cur;
}

/**
 * Saved comment cursor for `gh.commentsSince`: uses the task's own last handled comment timestamp,
 * or `null` when no comments have been processed yet on this task (including newly bound issues).
 */
export function commentBookmarkSince(task) {
  const gh = task?.github;
  if (!gh || !(Number(gh.commentsThrough) > 0)) return null;
  return typeof gh.commentsBookmarkAt === 'string' && gh.commentsBookmarkAt.trim() ? gh.commentsBookmarkAt.trim() : null;
}

/** Snapshot bookmark for a task's linked PR state so sync skips unchanged PRs and resumes on changes. */
export function buildPrBookmark(pr, reviews = []) {
  const maxReviewId = (Array.isArray(reviews) ? reviews : []).reduce((max, r) => {
    const id = Number(r?.id) || 0;
    return id > max ? id : max;
  }, 0);
  return {
    headSha: typeof pr?.head?.sha === 'string' ? pr.head.sha.trim() : '',
    state: String(pr?.state || '').toLowerCase(),
    merged: Boolean(pr?.merged || pr?.merged_at),
    updatedAt: typeof pr?.updated_at === 'string' ? pr.updated_at : null,
    lastReviewId: maxReviewId,
  };
}

/** True when a PR's metadata differs from the task's saved `prBookmark` (or no `updatedAt` is available). */
export function prChangedFromBookmark(pr, bookmark) {
  if (!isPlainObject(bookmark) || !bookmark.updatedAt || !pr?.updated_at) return true;
  const head = typeof pr?.head?.sha === 'string' ? pr.head.sha.trim() : '';
  const state = String(pr?.state || '').toLowerCase();
  const merged = Boolean(pr?.merged || pr?.merged_at);
  return bookmark.updatedAt !== pr.updated_at
    || bookmark.headSha !== head
    || bookmark.state !== state
    || Boolean(bookmark.merged) !== merged;
}
