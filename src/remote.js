import http from 'node:http';
import crypto from 'node:crypto';
import { handleRpc } from './mcp.js';
import { normalizeName } from './store.js';
import { hubVersion } from './version.js';

/**
 * The online hub: the same MCP tools over HTTPS (MCP "Streamable HTTP"), for apps that can only
 * reach servers on the internet (the ChatGPT app, Grok Bot). Runs on Google Cloud Run and reaches
 * the database with the service's own identity (no key files).
 *
 * Sign-in is OAuth 2.1 with PKCE and dynamic client registration, which is what ChatGPT's
 * connectors expect: the app opens hub's sign-in page, you enter your hub passcode and say which
 * AI the app is, and the app gets a token for that AI. Tools that need a fixed token (sent as
 * "Authorization: Bearer ...") can use one made with  hub online token --agent <name>.
 *
 * Nothing secret is stored readable: the passcode, codes and tokens are kept only as hashes.
 */

export const ONLINE_AGENTS = ['chatgpt', 'grok-bot', 'claude', 'codex', 'antigravity', 'grok', 'muse'];
const ACCESS_TTL = 3600e3; // 1 hour
const REFRESH_TTL = 60 * 86400e3; // 60 days
const CODE_TTL = 5 * 60e3;
const MAX_BODY = 1 << 20;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomToken = (prefix) => `${prefix}_${crypto.randomBytes(32).toString('base64url')}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- passcode ----------

export function hashPasscode(passcode, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(passcode), salt, 32).toString('hex') };
}

export function checkPasscode(passcode, stored) {
  if (!stored?.salt || !stored?.hash) return false;
  const a = Buffer.from(hashPasscode(passcode, stored.salt).hash, 'hex');
  const b = Buffer.from(stored.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A passcode that's easy to type: 5 groups of 5 letters and digits (about 120 bits). */
export function newPasscode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(25);
  const s = [...bytes].map((b) => chars[b % chars.length]).join('');
  return s.match(/.{5}/g).join('-');
}

/** Saves a new passcode (as a hash). With revoke, every app has to sign in again. */
export async function setPasscode(hub, passcode, { revoke = false } = {}) {
  await hub.db.collection('meta').doc('remote').set({ passcode: hashPasscode(passcode), updatedAt: hub.now() }, { merge: true });
  if (revoke) await revokeAll(hub);
}

export async function revokeAll(hub) {
  for (const col of ['remoteTokens', 'remoteCodes']) {
    const snap = await hub.db.collection(col).get();
    for (const d of snap.docs) await d.ref.delete();
  }
}

/** A long-lived token for tools that send a fixed "Authorization: Bearer" header. */
export async function makeStaticToken(hub, agent, label = '') {
  agent = normalizeName(agent, 'agent name');
  const token = randomToken('hubs');
  await hub.db.collection('remoteTokens').doc(sha256(token)).set({ kind: 'static', agent, label: String(label || ''), createdAt: hub.now(), expiresAt: null });
  return token;
}

// ---------- HTTP plumbing ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBody(req, text) {
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string';
  res.writeHead(status, {
    'content-type': isJson ? 'application/json' : 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(isJson ? {} : { 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" }),
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id',
    'access-control-expose-headers': 'www-authenticate, mcp-session-id',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

const oauthError = (res, status, error, description) => send(res, status, { error, error_description: description });

function baseUrl(req, fixed) {
  if (fixed) return fixed.replace(/\/+$/, '');
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
}

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;line-height:1.5;color:#1b1b1f}
h1{font-size:1.4rem}label{display:block;margin:1rem 0 .3rem;font-weight:600}input,select,button{font:inherit;padding:.6rem;width:100%;box-sizing:border-box;border:1px solid #888;border-radius:.5rem}
button{background:#5319e7;color:#fff;border:0;margin-top:1.2rem;cursor:pointer}.note{color:#555;font-size:.9rem}.err{color:#b00020;font-weight:600}
@media (prefers-color-scheme:dark){body{background:#121212;color:#eee}input,select{background:#222;color:#eee}.note{color:#aaa}}</style></head><body>${inner}</body></html>`;
}

/**
 * Who's asking: the last entry of X-Forwarded-For, which is the one the hosting front end adds
 * (earlier entries are whatever the caller sent, so they aren't trusted and can't pick the bucket).
 * Google documents this layout for its load balancers but not for a run.app address, so the deploy
 * review checks it against the live service through /health's `you` (AH-0003).
 */
export function clientAddress(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fwd[fwd.length - 1] || req.socket?.remoteAddress || 'unknown';
}

function guessAgent(clientName) {
  const n = String(clientName || '').toLowerCase();
  if (/chatgpt|openai/.test(n)) return 'chatgpt';
  if (/grok|cursor|xai/.test(n)) return 'grok-bot';
  if (/claude|anthropic/.test(n)) return 'claude';
  return 'chatgpt';
}

function validRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname));
  } catch {
    return false;
  }
}

// ---------- the server ----------

/**
 * Creates the online hub's HTTP request handler.
 * @param {{ getHub: () => import('./store.js').Hub, run: Function, publicUrl?: string, now?: () => Date }} opts
 */
export function createRemoteHandler({ getHub, run, publicUrl = process.env.HUB_PUBLIC_URL || '', now = () => new Date() }) {
  // Recent wrong passcodes, per address: one source that keeps guessing is slowed down without
  // locking everyone else out. After FREE_TRIES wrong ones, each try waits 1, 2, 4... seconds after
  // the last wrong one (at most 15 minutes), so people sharing an address wait seconds, not a
  // quarter of an hour. (The passcode is about 120 bits, so this is against noise, not guessing;
  // it's kept per instance of the service, which is enough for that.)
  const failures = new Map(); // address -> times of wrong passcodes
  const FREE_TRIES = 5;
  const FAILURE_WINDOW = 15 * 60e3;
  const waitFor = (list, t) => {
    if (list.length < FREE_TRIES) return 0;
    const delay = Math.min(FAILURE_WINDOW, 1000 * 2 ** (list.length - FREE_TRIES));
    return Math.max(0, list[list.length - 1] + delay - t);
  };
  const MAX_SOURCES = 10000;
  const recentFailures = (source, t) => {
    const list = (failures.get(source) || []).filter((at) => at >= t - FAILURE_WINDOW);
    if (list.length) failures.set(source, list);
    else failures.delete(source);
    return list;
  };
  // One passcode check at a time per address: a second one waiting on the database would see the
  // same failure history and get past the delay, so it's turned away until the first is done.
  const checking = new Set();
  const addFailure = (source, t) => {
    if (!failures.has(source) && failures.size >= MAX_SOURCES) {
      for (const [k, v] of failures) if (!v.some((at) => at >= t - FAILURE_WINDOW)) failures.delete(k);
      if (failures.size >= MAX_SOURCES) failures.delete(failures.keys().next().value);
    }
    failures.set(source, [...recentFailures(source, t), t]);
  };
  const col = (name) => getHub().db.collection(name);

  async function passcodeRecord() {
    const snap = await col('meta').doc('remote').get();
    return snap.exists ? snap.data().passcode : null;
  }

  async function issueTokens(agent, clientId) {
    const access = randomToken('hub');
    const refresh = randomToken('hubr');
    const t = now();
    await col('remoteTokens').doc(sha256(access)).set({ kind: 'access', agent, clientId, createdAt: t, expiresAt: new Date(t.getTime() + ACCESS_TTL) });
    await col('remoteTokens').doc(sha256(refresh)).set({ kind: 'refresh', agent, clientId, createdAt: t, expiresAt: new Date(t.getTime() + REFRESH_TTL) });
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: 'hub' };
  }

  async function tokenRecord(token, kinds) {
    if (!token) return null;
    const snap = await col('remoteTokens').doc(sha256(token)).get();
    if (!snap.exists) return null;
    const d = snap.data();
    if (!kinds.includes(d.kind) || expired(d.expiresAt)) return null;
    return { ref: snap.ref, ...d };
  }

  function expired(expiresAt) {
    const exp = expiresAt?.toDate ? expiresAt.toDate() : expiresAt ? new Date(expiresAt) : null;
    return Boolean(exp && exp.getTime() < now().getTime());
  }

  function unauthorized(res, base, why = 'Sign in to Agent Hub first.') {
    send(res, 401, { error: 'invalid_token', error_description: why }, {
      'www-authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", error="invalid_token"`,
    });
  }

  async function authorizePage(res, q, client, message = '') {
    const options = ONLINE_AGENTS.map((a) => `<option value="${a}"${a === (q.agent || guessAgent(client.client_name)) ? ' selected' : ''}>${a}</option>`).join('');
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(q[k] || '')}">`).join('');
    send(res, message ? 401 : 200, page('Sign in to Agent Hub', `<h1>Sign in to Agent Hub</h1>
<p><b>${esc(client.client_name || 'An app')}</b> wants to use your hub (tasks, handoffs and knowledge base).
It will be sent back to <b>${esc(new URL(q.redirect_uri).host)}</b>.</p>
${message ? `<p class="err">${esc(message)}</p>` : ''}
<form method="post" action="/authorize">${hidden}
<label for="agent">Which AI is this?</label><select id="agent" name="agent">${options}</select>
<label for="passcode">Your hub passcode</label><input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Allow</button></form>
<p class="note">The passcode was shown when you ran <code>hub online setup</code>. Lost it? Run <code>hub online passcode</code> on your computer.</p>`));
  }

  return async function handler(req, res) {
    const base = baseUrl(req, publicUrl);
    const url = new URL(req.url, base);
    const p = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (req.method === 'OPTIONS') return send(res, 204, '');

      // ---- discovery ----
      if (req.method === 'GET' && (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp')) {
        return send(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['hub'], resource_name: 'Agent Hub' });
      }
      if (req.method === 'GET' && (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration')) {
        return send(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['hub'],
        });
      }
      // /health, not /healthz: Cloud Run keeps paths ending in "z" for itself and never passes them on.
      if (req.method === 'GET' && (p === '/' || p === '/health' || p === '/healthz')) {
        // `you`: the address this caller is counted under for wrong passcodes (its own, so nothing is
        // given away). The deploy check sends a made-up X-Forwarded-For and expects its real address here.
        if (p !== '/') return send(res, 200, { ok: true, version: hubVersion().version, you: clientAddress(req) });
        return send(res, 200, page('Agent Hub', `<h1>Agent Hub</h1><p>This is your hub online. AI apps connect to <code>${esc(base)}/mcp</code>.</p>`));
      }

      // ---- client registration (RFC 7591) ----
      if (req.method === 'POST' && p === '/register') {
        const body = parseBody(req, await readBody(req));
        const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
        if (!uris.length || !uris.every(validRedirect)) return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be https (or http on localhost)');
        const clientId = `hubc_${crypto.randomBytes(16).toString('hex')}`;
        const client = { client_id: clientId, client_name: String(body.client_name || '').slice(0, 100), redirect_uris: uris, createdAt: now() };
        await col('remoteClients').doc(clientId).set(client);
        return send(res, 201, {
          client_id: clientId, client_name: client.client_name, redirect_uris: uris, client_id_issued_at: Math.floor(now().getTime() / 1000),
          token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        });
      }

      // ---- authorization ----
      if (p === '/authorize' && (req.method === 'GET' || req.method === 'POST')) {
        const q = req.method === 'GET' ? Object.fromEntries(url.searchParams) : parseBody(req, await readBody(req));
        const snap = q.client_id ? await col('remoteClients').doc(String(q.client_id)).get() : null;
        if (!snap?.exists) return send(res, 400, page('Agent Hub', '<h1>Unknown app</h1><p>This app isn\'t registered with your hub. Remove the connector and add it again.</p>'));
        const client = snap.data();
        if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return send(res, 400, page('Agent Hub', '<h1>Wrong return address</h1><p>The app asked to be sent somewhere it didn\'t register.</p>'));
        const back = (params) => {
          const to = new URL(q.redirect_uri);
          for (const [k, v] of Object.entries(params)) if (v) to.searchParams.set(k, v);
          res.writeHead(302, { location: to.toString(), 'cache-control': 'no-store' });
          res.end();
        };
        if ((q.response_type && q.response_type !== 'code') && req.method === 'GET') return back({ error: 'unsupported_response_type', state: q.state });
        if (!q.code_challenge || (q.code_challenge_method || 'plain') !== 'S256') return back({ error: 'invalid_request', error_description: 'PKCE with S256 is required', state: q.state });
        if (req.method === 'GET') return authorizePage(res, q, client);

        // POST: check the passcode
        const t = now().getTime();
        const source = clientAddress(req);
        const wait = waitFor(recentFailures(source, t), t);
        if (wait > 0) {
          const s = Math.ceil(wait / 1000);
          return authorizePage(res, q, client, `Too many wrong passcodes. Wait ${s < 120 ? `${s} second${s === 1 ? '' : 's'}` : `${Math.ceil(s / 60)} minutes`} and try again.`);
        }
        if (checking.has(source)) return authorizePage(res, q, client, 'Another sign-in from your address is being checked. Try again in a moment.');
        checking.add(source);
        let right;
        try {
          const stored = await passcodeRecord();
          if (!stored) return authorizePage(res, q, client, 'No passcode is set yet. Run  hub online setup  on your computer.');
          right = checkPasscode(String(q.passcode || '').trim(), stored);
          if (!right) addFailure(source, now().getTime());
        } finally {
          checking.delete(source);
        }
        if (!right) return authorizePage(res, q, client, 'That passcode isn\'t right.');
        let agent;
        try {
          agent = normalizeName(q.agent || guessAgent(client.client_name), 'agent name');
        } catch {
          agent = guessAgent(client.client_name);
        }
        const code = randomToken('hubcode');
        await col('remoteCodes').doc(sha256(code)).set({ clientId: client.client_id, redirectUri: q.redirect_uri, challenge: q.code_challenge, agent, expiresAt: new Date(t + CODE_TTL) });
        return back({ code, state: q.state });
      }

      // ---- tokens ----
      if (req.method === 'POST' && p === '/token') {
        const body = parseBody(req, await readBody(req));
        if (body.grant_type === 'authorization_code') {
          const ref = col('remoteCodes').doc(sha256(body.code || ''));
          const db = getHub().db;
          const rec = await db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            if (!s.exists) return null;
            tx.delete(ref); // a code works once
            return s.data();
          });
          if (!rec) return oauthError(res, 400, 'invalid_grant', 'This sign-in code is unknown or already used.');
          const exp = rec.expiresAt?.toDate ? rec.expiresAt.toDate() : new Date(rec.expiresAt);
          if (exp.getTime() < now().getTime()) return oauthError(res, 400, 'invalid_grant', 'This sign-in code has expired.');
          if (body.client_id && body.client_id !== rec.clientId) return oauthError(res, 400, 'invalid_grant', 'This code was given to another app.');
          if (body.redirect_uri && body.redirect_uri !== rec.redirectUri) return oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match.');
          const challenge = crypto.createHash('sha256').update(String(body.code_verifier || '')).digest('base64url');
          if (!body.code_verifier || challenge !== rec.challenge) return oauthError(res, 400, 'invalid_grant', 'PKCE check failed.');
          return send(res, 200, await issueTokens(rec.agent, rec.clientId));
        }
        if (body.grant_type === 'refresh_token') {
          // Checked and used up in one transaction: a refresh token works once, even if two requests race.
          const token = String(body.refresh_token || '');
          const ref = col('remoteTokens').doc(sha256(token));
          const rec = !token ? { error: 'Sign in again.' } : await getHub().db.runTransaction(async (tx) => {
            const s = await tx.get(ref);
            if (!s.exists) return { error: 'Sign in again.' };
            const d = s.data();
            if (d.kind !== 'refresh' || expired(d.expiresAt)) return { error: 'Sign in again.' };
            if (body.client_id && body.client_id !== d.clientId) return { error: 'This token belongs to another app.' };
            tx.delete(ref);
            return d;
          });
          if (rec.error) return oauthError(res, 400, 'invalid_grant', rec.error);
          return send(res, 200, await issueTokens(rec.agent, rec.clientId));
        }
        return oauthError(res, 400, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
      }

      // ---- MCP ----
      if (p === '/mcp') {
        if (req.method === 'GET') return send(res, 405, { error: 'This server answers POST requests only (no event stream).' }, { allow: 'POST' });
        if (req.method === 'DELETE') return send(res, 200, {});
        if (req.method !== 'POST') return send(res, 405, { error: 'Use POST.' }, { allow: 'POST' });
        const auth = String(req.headers.authorization || '');
        const m = auth.match(/^Bearer\s+(\S+)$/i);
        const rec = m ? await tokenRecord(m[1], ['access', 'static']) : null;
        if (!rec) return unauthorized(res, base, m ? 'This sign-in has expired or was revoked.' : 'Sign in to Agent Hub first.');
        let msg;
        try {
          msg = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        }
        const ctx = { getHub, cwd: '/' };
        const opts = { run, ctx, agent: rec.agent, desktop: true, online: true };
        if (Array.isArray(msg)) {
          const out = (await Promise.all(msg.map((x) => handleRpc(x, opts)))).filter(Boolean);
          return out.length ? send(res, 200, out) : send(res, 202, '');
        }
        const out = await handleRpc(msg, opts);
        return out ? send(res, 200, out) : send(res, 202, '');
      }

      return send(res, 404, { error: 'not found' });
    } catch (e) {
      if (e.status === 413) return send(res, 413, { error: 'Request too large.' });
      if (e instanceof SyntaxError) return send(res, 400, { error: 'invalid_request', error_description: 'Body is not valid JSON.' });
      console.error(e);
      return send(res, 500, { error: 'server_error', error_description: 'Something went wrong in the hub.' });
    }
  };
}

/** Starts the online hub (used on Cloud Run: PORT is set by the platform). */
export function startRemote({ getHub, run, port = Number(process.env.PORT) || 8080 }) {
  const server = http.createServer(createRemoteHandler({ getHub, run }));
  return new Promise((resolve) => {
    server.listen(port, () => {
      console.error(`Agent Hub online, listening on port ${port}`);
      resolve(server);
    });
  });
}
