// AH-0284 step 1: `hub doctor` checks that GitHub itself (not just the hub) stops anyone but
// the owner merging into the default branch. Read-only: it only issues GET requests.

const G = 'GitHub';
const ADMIN_ROLE_ID = 5; // GitHub's built-in "Repository admin" role
const PLAN = 'docs/plans/AH-0284-only-casey-merges.md';

const mk = (status, label, detail, fix) => ({ group: G, status, label, detail, ...(fix ? { fix } : {}) });

/** owner/name from a GitHub remote URL, or null. */
export function parseGithubRemote(url) {
  const m = /(?:^|[@/])github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(url || '').trim());
  return m ? { owner: m[1], name: m[2] } : null;
}

/** GitHub ref-name patterns are fnmatch globs: * stays in one path part, ** crosses /, ?, [..] and braces. */
export function fnmatchRef(pattern, ref) {
  let re = '';
  let depth = 0;
  const p = String(pattern);
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        i += 1;
        if (p[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[' && p.indexOf(']', i + 2) !== -1) {
      const end = p.indexOf(']', i + 2);
      let cls = p.slice(i + 1, end).replace(/\\/g, '\\\\');
      if (cls[0] === '!') cls = `^${cls.slice(1)}`;
      re += `[${cls}]`;
      i = end;
    } else if (c === '{') { depth += 1; re += '(?:'; }
    else if (c === '}' && depth) { depth -= 1; re += ')'; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`).test(ref); } catch { return false; }
}

/**
 * The default way to read GitHub: through `gh api` when gh is signed in (so private repositories and
 * ruleset details work), otherwise an unauthenticated request. Returns { status, json }.
 */
export function makeGithubApi({ run, signedIn, fetchImpl = globalThis.fetch }) {
  return async (path) => {
    if (signedIn) {
      const r = await run('gh', ['api', '-i', '-H', 'Accept: application/vnd.github+json', path]);
      let status = r.code === 0 ? 200 : 0;
      let rest = String(r.out || '');
      // gh -i can print several header blocks (a redirect, then the answer): the last one counts.
      for (;;) {
        const m = /^\s*HTTP\/[\d.]+\s+(\d{3})/.exec(rest);
        if (!m) break;
        status = Number(m[1]);
        const sep = /\r?\n\r?\n/.exec(rest);
        rest = sep ? rest.slice(sep.index + sep[0].length) : '';
      }
      const body = rest.trim();
      let json = null;
      try { json = JSON.parse(body); } catch { /* not JSON */ }
      return { status, json };
    }
    const res = await fetchImpl(`https://api.github.com${path}`, { signal: AbortSignal.timeout(10000), headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agent-hub-doctor' } });
    let json = null;
    try { json = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, json };
  };
}

const reason = (status) => (status === 403 ? 'GitHub refused the request (403, possibly a rate limit)' : status === 404 ? 'GitHub says not found (404: private repository or no access)' : status === 0 ? 'GitHub could not be reached' : `GitHub answered ${status}`);

function targetsDefault(ruleset, branch) {
  if (ruleset?.target && ruleset.target !== 'branch') return false;
  if (ruleset?.enforcement && ruleset.enforcement !== 'active') return false;
  const inc = ruleset?.conditions?.ref_name?.include || [];
  const exc = ruleset?.conditions?.ref_name?.exclude || [];
  const ref = `refs/heads/${branch}`;
  const hits = (list) => list.some((p) => p === '~DEFAULT_BRANCH' || p === '~ALL' || fnmatchRef(p, ref));
  return hits(inc) && !hits(exc);
}

/**
 * Returns the doctor checks for the repository's default branch.
 * api(path) -> { status, json } (throws on a network failure); signedIn says ruleset details may be readable.
 */
export async function githubRulesChecks({ repo, api, signedIn = false }) {
  const checks = [];
  const cloud = mk('info', 'Cloud sessions', 'Cloud sessions that post as the owner (Claude Code on the web, Codex cloud tasks) look like the owner to GitHub and are outside this check.');
  const get = async (p) => {
    try { return await api(p); } catch { return { status: 0, json: null }; }
  };
  const base = `/repos/${repo.owner}/${repo.name}`;
  const info = await get(base);
  if (info.status !== 200 || !info.json) {
    return [mk('info', 'Merge rules', `Not checked: ${reason(info.status)}.`), cloud];
  }
  const branch = info.json.default_branch || 'main';
  const ownerLogin = info.json.owner?.login || repo.owner;
  const ownerId = info.json.owner?.id;

  const rules = await get(`${base}/rules/branches/${encodeURIComponent(branch)}`);
  if (rules.status !== 200 || !Array.isArray(rules.json)) {
    checks.push(mk('info', 'Restrict updates', `Not checked: ${reason(rules.status)}.`));
  } else if (!rules.json.some((r) => r.type === 'update')) {
    checks.push(mk('warn', 'Restrict updates', `${branch} has no "Restrict updates" rule, so any GitHub sign-in with write access can merge. Fix: follow "Casey's steps for step 1" in ${PLAN}.`));
  } else {
    checks.push(mk('ok', 'Restrict updates', `${branch} has a "Restrict updates" rule`));
  }

  if (info.json.allow_auto_merge === true) checks.push(mk('warn', 'Auto-merge', 'auto-merge is on (the hub never turns it on; turn it off in the repository settings)'));

  if (!signedIn) {
    checks.push(mk('info', 'Bypass list', 'Bypass list not checked (no sign-in that can read rulesets).'));
  } else {
    checks.push(...await bypassChecks({ base, branch, ownerLogin, ownerId, get }));
  }
  checks.push(cloud);
  return checks;
}

async function bypassChecks({ base, branch, ownerLogin, ownerId, get }) {
  const unchecked = (why) => [mk('info', 'Bypass list', `Bypass list not checked (${why}).`)];
  const summaries = [];
  for (let page = 1; ; page++) {
    const list = await get(`${base}/rulesets?includes_parents=false&per_page=100&page=${page}`);
    if (list.status !== 200 || !Array.isArray(list.json)) return unchecked(reason(list.status));
    summaries.push(...list.json);
    if (list.json.length < 100) break;
  }
  const out = [];
  let adminBypass = false;
  let incomplete = false;
  let checked = 0;
  for (const summary of summaries) {
    if (summary.enforcement && summary.enforcement !== 'active') continue;
    if (summary.target && summary.target !== 'branch') continue;
    const detail = await get(`${base}/rulesets/${summary.id}`);
    if (detail.status !== 200 || !detail.json) { incomplete = true; continue; }
    const rs = detail.json;
    if (!targetsDefault(rs, branch)) continue;
    if (!Array.isArray(rs.bypass_actors)) { incomplete = true; continue; }
    checked += 1;
    const hasUpdate = (rs.rules || []).some((r) => r.type === 'update');
    for (const actor of rs.bypass_actors) {
      const isAdmin = actor.actor_type === 'RepositoryRole' && actor.actor_id === ADMIN_ROLE_ID;
      const isOwner = actor.actor_type === 'User' && ownerId != null && actor.actor_id === ownerId;
      if (isAdmin) adminBypass = true;
      if (!isAdmin && !isOwner) {
        out.push(mk('warn', 'Bypass list', `${rs.name} can be bypassed by ${actor.actor_type} ${actor.actor_id}`));
        continue;
      }
      if (hasUpdate && actor.bypass_mode !== 'exempt') {
        out.push(mk('warn', 'Bypass list', `${rs.name}: the owner's bypass is "${actor.bypass_mode}", not "exempt". The owner will be asked to tick the bypass box and the CI check is skipped.`));
      }
    }
  }
  if (adminBypass) {
    const admins = [];
    let page = 1;
    let readable = true;
    for (;;) {
      const r = await get(`${base}/collaborators?permission=admin&per_page=100&page=${page}`);
      if (r.status !== 200 || !Array.isArray(r.json)) { readable = false; break; }
      admins.push(...r.json.map((u) => u.login));
      if (r.json.length < 100) break;
      page += 1;
    }
    if (!readable) incomplete = true;
    for (const login of admins) {
      if (login.toLowerCase() !== String(ownerLogin).toLowerCase()) out.push(mk('warn', 'Bypass list', `Repository admin includes ${login}, who can bypass the rules`));
    }
  }
  if (incomplete) out.push(...unchecked('GitHub did not show every ruleset or its bypass data'));
  if (!out.length && checked) out.push(mk('ok', 'Bypass list', 'only the owner can bypass the rules on the default branch'));
  return out;
}
