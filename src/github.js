import { ghEnv } from './gh-env.js';
import { spawn } from 'node:child_process';
import { readConfig } from './config.js';
import { HubError } from './errors.js';
import { which } from './doctor.js';
import { neutralizeGitHubMentions } from './github-mentions.js';
import { safeGuardSettings, scrubText } from './guard.js';

/**
 * Talks to GitHub through the `gh` command, so it uses each computer's own GitHub
 * sign-in (no keys in the hub). Output is always read as UTF-8: reading it in the
 * system's default encoding silently broke a similar tool on Windows.
 */

export const PHASE_LABEL = (p) => `phase: ${p}`;
export const LABELS = [
  ...['triage', 'planning', 'spec', 'design', 'dev', 'test', 'review', 'runbook', 'deploy', 'done', 'cancelled'].map((p) => ({
    name: PHASE_LABEL(p), color: { triage: 'ededed', planning: 'c5def5', spec: 'bfdadc', design: 'd4c5f9', dev: '0e8a16', test: '1d76db', review: 'fbca04', runbook: 'f9d0c4', deploy: 'b60205', done: 'cccccc', cancelled: 'eeeeee' }[p],
    description: `Agent Hub phase: ${p}`,
  })),
  { name: 'P0', color: 'b60205', description: 'Agent Hub priority: critical' },
  { name: 'P1', color: 'b60205', description: 'Agent Hub priority: high' },
  { name: 'P2', color: 'fbca04', description: 'Agent Hub priority: normal' },
  { name: 'P3', color: 'c2e0c6', description: 'Agent Hub priority: low' },
  { name: 'agent-hub', color: '5319e7', description: 'Tracked as an Agent Hub task' },
  { name: 'needs review', color: 'e99695', description: 'Agent Hub: waiting for a review by another AI' },
];

/** Hidden markers: the authoritative link between an issue (or comment) and the hub. */
export const taskMarker = (id) => `<!-- agent-hub:task=${id} -->`;
export const EVENT_MARKER = '<!-- agent-hub:event -->';
export const TASK_MARKER_RE = /<!-- agent-hub:task=([A-Z][A-Z0-9]*-\d+) -->/;

/** People whose issues the hub trusts to link to a task (GitHub's own word for who they are). */
export const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// Issue and PR conversation comments both use the issues endpoint.
const MARKDOWN_WRITE = /^\/?repos\/([^/]+)\/[^/]+\/(?:issues(?:\/\d+(?:\/comments)?|\/comments\/\d+)?|pulls(?:\/\d+)?)\/?(?:\?.*)?$/i;

/** How long one gh call may take before the hub stops waiting for it (a stalled network never answers). */
export const GH_TIMEOUT_MS = 2 * 60_000;

/** Runs `gh` and returns its output. Rejects with the reason gh gave, or when it hasn't answered in timeoutMs. */
export function ghRunner({ timeoutMs = GH_TIMEOUT_MS, exe: exeOverride } = {}) {
  return (args, input) =>
    new Promise((resolve, reject) => {
      const env = exeOverride ? process.env : ghEnv();
      const exe = exeOverride || which('gh', env) || 'gh';
      let child;
      try {
        child = spawn(exe, args, { windowsHide: true, env: { ...env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } });
      } catch (e) {
        reject(new HubError(`Couldn't run the GitHub CLI (gh): ${e.message}`));
        return;
      }
      const out = [];
      const err = [];
      let timedOut = false;
      const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs) : null;
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => err.push(d));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new HubError(e.code === 'ENOENT' ? 'The GitHub CLI (gh) is not installed. Run the Agent Hub installer.' : `gh failed: ${e.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut) {
          reject(new HubError(`GitHub didn't answer within ${Math.round(timeoutMs / 1000)} seconds (gh ${args.slice(0, 3).join(' ')}): timed out, so the hub stopped waiting.`));
          return;
        }
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8').trim();
        if (code === 0) resolve(stdout);
        else {
          const e = new HubError(`GitHub said: ${stderr.split('\n')[0] || `gh exited with code ${code}`}`);
          e.stderr = stderr;
          reject(e);
        }
      });
      if (input != null) child.stdin.end(input);
      else child.stdin.end();
    });
}

export class GitHub {
  constructor(run = ghRunner()) {
    this.run = run;
    this.labelled = new Set();
  }

  async api(method, path, body) {
    const args = ['api', '-X', method, path, '-H', 'Accept: application/vnd.github+json'];
    const destination = (method === 'POST' || method === 'PATCH') && body && typeof body === 'object' ? MARKDOWN_WRITE.exec(path) : null;
    if (destination) {
      // AH-0115 backstop: nothing the hub posts to GitHub carries a secret or hidden text.
      const settings = safeGuardSettings(readConfig());
      for (const key of ['title', 'body']) {
        if (typeof body[key] === 'string') body = { ...body, [key]: scrubText(body[key], settings) };
      }
      if (typeof body.body === 'string') {
        const allowlist = readConfig()?.github?.mentionAllowlist;
        body = { ...body, body: neutralizeGitHubMentions(body.body, destination[1], allowlist) };
      }
    }
    if (body !== undefined) args.push('--input', '-');
    const out = await this.run(args, body !== undefined ? JSON.stringify(body) : undefined);
    if (!out.trim()) return null;
    try {
      return JSON.parse(out);
    } catch {
      throw new HubError(`GitHub returned something unreadable for ${method} ${path}. Refusing to guess.`);
    }
  }

  /** Every item of a paged list (one JSON object per line via --jq). */
  async list(path) {
    const out = await this.run(['api', '--paginate', path, '-H', 'Accept: application/vnd.github+json', '--jq', '.[]']);
    return out.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  }

  async ensureLabels(repo) {
    if (this.labelled.has(repo)) return;
    const have = new Set((await this.list(`repos/${repo}/labels?per_page=100`)).map((l) => l.name.toLowerCase()));
    for (const l of LABELS) {
      if (!have.has(l.name.toLowerCase())) await this.api('POST', `repos/${repo}/labels`, l);
    }
    this.labelled.add(repo);
  }

  async createIssue(repo, { title, body, labels }) {
    const r = await this.api('POST', `repos/${repo}/issues`, { title, body, labels });
    return { number: r.number, url: r.html_url };
  }

  issueLabels(repo, number) {
    return this.list(`repos/${repo}/issues/${number}/labels?per_page=100`);
  }

  addIssueLabels(repo, number, labels) {
    return this.api('POST', `repos/${repo}/issues/${number}/labels`, { labels });
  }

  async removeIssueLabel(repo, number, name) {
    try {
      await this.api('DELETE', `repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`);
    } catch (e) {
      // Another writer may already have removed it. Confirm before treating a 404 as success.
      if (!/HTTP 404\b/.test(e.stderr || '') ||
          (await this.issueLabels(repo, number)).some((label) => label.name === name)) throw e;
    }
  }

  updateIssue(repo, number, patch) {
    return this.api('PATCH', `repos/${repo}/issues/${number}`, patch);
  }

  comment(repo, number, body) {
    return this.api('POST', `repos/${repo}/issues/${number}/comments`, { body });
  }

  /** Issues (not pull requests) updated since an ISO time, oldest first. */
  async issuesSince(repo, since) {
    const q = `state=all&sort=updated&direction=asc&per_page=100${since ? `&since=${encodeURIComponent(since)}` : ''}`;
    return (await this.list(`repos/${repo}/issues?${q}`)).filter((i) => !i.pull_request);
  }

  async commentsSince(repo, number, since) {
    return this.list(`repos/${repo}/issues/${number}/comments?per_page=100${since ? `&since=${encodeURIComponent(since)}` : ''}`);
  }

  /** The login this computer's `gh` is signed in as (asked once). */
  async me() {
    if (this.login === undefined) {
      try {
        this.login = String((await this.api('GET', 'user'))?.login || '').toLowerCase() || null;
      } catch {
        this.login = null;
      }
    }
    return this.login;
  }

  /** Who last closed or reopened an issue ("closed" / "reopened"), from its events; null if unknown. */
  async lastActor(repo, number, event) {
    try {
      const events = (await this.list(`repos/${repo}/issues/${number}/events?per_page=100`)).filter((e) => e.event === event);
      return events.length ? events[events.length - 1].actor?.login || null : null;
    } catch {
      return null;
    }
  }

  /** True if the person can write to the repository (admin, maintain or write). Any doubt means no. */
  async canMaintain(repo, login) {
    if (!login) return false;
    try {
      const r = await this.api('GET', `repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`);
      return ['admin', 'maintain', 'write'].includes(r?.permission);
    } catch {
      return false;
    }
  }

  pullRequest(repo, number) {
    return this.api('GET', `repos/${repo}/pulls/${number}`);
  }

  pullRequestReviews(repo, number) {
    return this.list(`repos/${repo}/pulls/${number}/reviews?per_page=100`);
  }

  commitCheckRuns(repo, sha) {
    return this.api('GET', `repos/${repo}/commits/${sha}/check-runs?per_page=100`);
  }

  commitStatus(repo, sha) {
    return this.api('GET', `repos/${repo}/commits/${sha}/status?per_page=100`);
  }

  async repoExists(repo) {
    try {
      const r = await this.api('GET', `repos/${repo}`);
      return Boolean(r?.full_name);
    } catch {
      return false;
    }
  }
}

/** "owner/name" from a GitHub URL or "owner/name"; null if it isn't one. */
export function parseRepo(s) {
  const t = String(s || '').trim().replace(/\.git$/, '');
  let m = t.match(/^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+)\/?$/i);
  if (m) return `${m[1]}/${m[2]}`;
  m = t.match(/^([\w.-]+)\/([\w.-]+)$/);
  return m ? `${m[1]}/${m[2]}` : null;
}
