// AH-0284 Step 2a: mint a short-lived GitHub App installation token for one AI (spec B2.1, B2.6).
// Runs only in the hub process on the operator account. Uses node:crypto and fetch: no SDK, no package.
import { createSign, createPrivateKey } from 'node:crypto';
import { HubError } from './errors.js';
import path from 'node:path';
import { hubDir } from './config.js';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';

// The only permissions a job token can ever carry. There is deliberately no argument to change them (T2.3).
const PERMISSIONS = Object.freeze({ contents: 'write', pull_requests: 'write' });
const API = 'https://api.github.com';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export class GithubAppError extends HubError {
  constructor(message, code) {
    super(message);
    this.name = 'GithubAppError';
    this.code = code;
  }
}

function rateLimitDelay({ status, headers }, now) {
  if (status !== 403 && status !== 429) return null;
  const remaining = headers?.get('x-ratelimit-remaining');
  const reset = headers?.get('x-ratelimit-reset');
  const retry = headers?.get('retry-after');
  const exhausted = remaining === '0' || (remaining == null && reset != null);
  if (status === 403 && retry == null && !exhausted) {
    return null;
  }
  if (retry != null) {
    if (/^\d+$/.test(retry)) return Number(retry) * 1000;
    const date = Date.parse(retry);
    if (Number.isFinite(date)) return Math.max(0, date - now());
  }
  const seconds = Number(reset);
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(0, seconds * 1000 - now()) : 60000;
}

/** Signs an RS256 JWT for the app: iat now-60s, exp now+9 min, iss appId. */
export function signAppJwt({ appId, privateKey, now = () => Date.now(), ai = 'the AI' }) {
  let key;
  try {
    key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== 'rsa') throw new Error();
  } catch {
    throw new GithubAppError(`Invalid private key for ${ai}.`, 'invalid-key');
  }
  const sec = Math.floor(now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: sec - 60, exp: sec + 540, iss: String(appId) }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${body}`);
  try {
    return `${head}.${body}.${b64url(signer.sign(key))}`;
  } catch {
    throw new GithubAppError(`Invalid private key for ${ai}.`, 'invalid-key');
  }
}

// Only read keys from the operator's private key directory. Check the opened
// descriptor so swapping a file between validation and read cannot redirect it.
function readOperatorKey(file) {
  const folder = path.resolve(hubDir(), 'github-apps');
  if (!process.getuid || !constants.O_NOFOLLOW || path.dirname(file) !== folder) throw new Error();
  const owned = (stat, mode) => stat.uid === process.getuid() && (stat.mode & 0o7777) === mode;
  const dir = lstatSync(folder);
  if (!dir.isDirectory() || !owned(dir, 0o700)) throw new Error();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const key = fstatSync(fd);
    if (!key.isFile() || !owned(key, 0o600)) throw new Error();
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function readKey(keyPath, ai, readFile) {
  try {
    return readFile(keyPath, 'utf8');
  } catch {
    throw new GithubAppError(`The key for ${ai}'s GitHub app can't be read at ${keyPath}.`, 'key-unreadable');
  }
}

/**
 * Mints an installation token limited to one repository and contents + pull_requests write.
 * app: { appId, installationId, keyPath }. Returns { token, expiresAt }. Messages never contain the token or key.
 * Retries: network failure once after 2 s; rate limit once after Retry-After or the reset time.
 */
export async function mintJobToken({
  ai,
  app,
  repo,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  readFile = readOperatorKey,
}) {
  const pem = readKey(app.keyPath, ai, readFile);
  const payload = JSON.stringify({ repositories: [repo.name], permissions: { ...PERMISSIONS } });
  const url = `${API}/app/installations/${encodeURIComponent(app.installationId)}/access_tokens`;
  const request = (jwt) =>
    fetchImpl(url, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${jwt}`, 'User-Agent': 'agent-hub', 'Content-Type': 'application/json' },
      body: payload,
    });

  let networkRetried = false;
  let rateRetried = false;
  for (;;) {
    let res;
    // A rate-limit wait can outlast the JWT. Sign each attempt separately.
    const jwt = signAppJwt({ appId: app.appId, privateKey: pem, now, ai });
    try {
      res = await request(jwt);
    } catch {
      if (networkRetried) throw new GithubAppError(`Cannot reach GitHub for ${ai}.`, 'network');
      networkRetried = true;
      await sleep(2000);
      continue;
    }
    if (res.status === 201 || res.status === 200) {
      let json;
      try { json = await res.json(); } catch { json = null; }
      if (!json?.token) throw new GithubAppError(`GitHub gave no token for ${ai}.`, 'no-token');
      return { token: json.token, expiresAt: json.expires_at || new Date(now() + 3600 * 1000).toISOString() };
    }
    if (res.status === 401) throw new GithubAppError(`GitHub did not accept ${ai}'s app key. Make a new private key and run "hub github app-key ${ai}".`, 'unauthorized');
    if (res.status === 404) throw new GithubAppError(`${ai}'s app isn't installed on ${repo.name}.`, 'not-installed');
    if (res.status === 422) throw new GithubAppError(`App permissions insufficient for ${repo.name}.`, 'permissions');
    const wait = rateLimitDelay(res, now);
    if (wait !== null) {
      if (rateRetried) throw new GithubAppError(`GitHub rate limit for ${ai}.`, 'rate-limit');
      rateRetried = true;
      await sleep(wait);
      continue;
    }
    throw new GithubAppError(`GitHub answered ${res.status} for ${ai}'s app.`, 'http');
  }
}
