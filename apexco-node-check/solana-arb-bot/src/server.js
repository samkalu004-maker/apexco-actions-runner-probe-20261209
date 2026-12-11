import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Connection } from './stubs.js';
import { decode as decodeBase58, encode as encodeBase58 } from './bs58.js';
import { tgMessage } from './telegram.js';
import { quoteAsset } from './units.js';
import { AGENT_REGISTRY } from './agents/registry.js';
import { SupabaseAgentStore } from './agents/agent-store.js';
import { AGENT_JOB_TYPES } from './agents/agent-job-types.js';
import { isSolanaOnlyApiRequestAllowed } from './solana-only-mode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Parse and constrain a legacy Solana transaction to one fee-payer signature
// and one Memo instruction. This intentionally rejects v0/ALT and all other
// instruction shapes for the wallet sign-only proof.
const PHANTOM_MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
function readShortVec(bytes, cursor) {
  let value = 0, shift = 0;
  for (let i = 0; i < 3; i++) {
    if (cursor.offset >= bytes.length) throw new Error('Truncated transaction');
    const b = bytes[cursor.offset++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return value;
    shift += 7;
  }
  throw new Error('Invalid short-vector length');
}
function takeBytes(bytes, cursor, length) {
  if (!Number.isSafeInteger(length) || length < 0 || cursor.offset + length > bytes.length) throw new Error('Truncated transaction');
  const out = bytes.slice(cursor.offset, cursor.offset + length);
  cursor.offset += length;
  return out;
}
export function validatePhantomMemoTransaction(encoded, challenge) {
  if (typeof encoded !== 'string' || encoded.length > 12000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid signed transaction encoding');
  const wire = Buffer.from(encoded, 'base64');
  if (wire.length < 150 || wire.length > 4096 || wire.toString('base64') !== encoded) throw new Error('Invalid signed transaction size or encoding');
  const cursor = { offset: 0 };
  const sigCount = readShortVec(wire, cursor);
  if (sigCount !== 1) throw new Error('Expected exactly one wallet signature');
  const signature = takeBytes(wire, cursor, 64);
  if (signature.every((b) => b === 0)) throw new Error('Wallet signature is missing');
  const messageOffset = cursor.offset;
  const header = takeBytes(wire, cursor, 3);
  if (header[0] !== 1 || header[1] !== 0 || header[2] !== 1) throw new Error('Unexpected transaction signer/header layout');
  const accountCount = readShortVec(wire, cursor);
  if (accountCount !== 2) throw new Error('Unexpected transaction account list');
  const accounts = [takeBytes(wire, cursor, 32), takeBytes(wire, cursor, 32)];
  if (encodeBase58(accounts[0]) !== challenge.publicKey) throw new Error('Transaction fee payer does not match the connected Phantom wallet');
  if (encodeBase58(accounts[1]) !== PHANTOM_MEMO_PROGRAM) throw new Error('Only the Solana Memo program is allowed in this test');
  const recentBlockhash = takeBytes(wire, cursor, 32);
  if (encodeBase58(recentBlockhash) !== challenge.blockhash) throw new Error('Transaction blockhash does not match the issued mainnet challenge');
  const instructionCount = readShortVec(wire, cursor);
  if (instructionCount !== 1) throw new Error('Exactly one Memo instruction is required');
  const programIndex = takeBytes(wire, cursor, 1)[0];
  const accountIndexCount = readShortVec(wire, cursor);
  const accountIndexes = takeBytes(wire, cursor, accountIndexCount);
  const dataLength = readShortVec(wire, cursor);
  const data = takeBytes(wire, cursor, dataLength);
  if (cursor.offset !== wire.length || programIndex !== 1 || accountIndexCount !== 0 || data.toString('utf8') !== challenge.memo) {
    throw new Error('Transaction instructions differ from the issued harmless Memo challenge');
  }
  const message = wire.slice(messageOffset);
  const publicKeyDer = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(accounts[0])]);
  const publicKey = crypto.createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' });
  if (!crypto.verify(null, message, publicKey, Buffer.from(signature))) throw new Error('Ed25519 signature verification failed');
  return { signature: encodeBase58(signature), messageBytes: message.length };
}


const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

async function remoteSupabase(path, options = {}) {
  let url = String(process.env.SUPABASE_URL || '').trim();
  while (url.endsWith('/')) url = url.slice(0, -1);
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) throw new Error('Remote dashboard requires Supabase server credentials');
  const response = await fetch(url + '/rest/v1/' + path, {
    ...options,
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error('Supabase ' + response.status + ': ' + body.slice(0, 300));
  return body ? JSON.parse(body) : null;
}

async function readRemoteWorker() {
  const rows = await remoteSupabase('apexco_worker_status?select=worker_id,status,last_heartbeat_at,last_scan_at,last_scan_ok,last_error,details&order=last_heartbeat_at.desc&limit=1');
  if (!Array.isArray(rows) || !rows.length) return null;
  const row = rows[0];
  const heartbeatAgeMs = row.last_heartbeat_at ? Math.max(0, Date.now() - Date.parse(row.last_heartbeat_at)) : null;
  const heartbeatFresh = Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs <= 45000;
  return {
    ...row,
    heartbeatAgeMs,
    heartbeatFresh,
    effectiveStatus: heartbeatFresh && row.status === 'running' ? 'running' : 'stale',
  };
}

async function enqueueRemoteCommand(command, req, payload = {}, explicitIdempotencyKey = '') {
  const supplied = String(explicitIdempotencyKey || req.headers['idempotency-key'] || '').trim();
  const idempotencyKey = supplied.slice(0, 180) || ('dashboard-' + command + '-' + Math.floor(Date.now() / 10000));
  const rows = await remoteSupabase('apexco_commands?on_conflict=idempotency_key', {
    method: 'POST',
    headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
    body: JSON.stringify([{
      command,
      payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {},
      idempotency_key: idempotencyKey,
    }]),
  });
  if (Array.isArray(rows) && rows.length) return rows[0];
  const existing = await remoteSupabase('apexco_commands?idempotency_key=eq.' + encodeURIComponent(idempotencyKey)
    + '&select=id,command,status&limit=1');
  return Array.isArray(existing) ? existing[0] : null;
}

/**
 * Control API + live dashboard.
 *  GET  /api/state            -> full bot snapshot
 *  POST /api/pairs/:id/toggle -> { enabled: bool }
 *  POST /api/pairs/:id/amount -> { amountUsd: number }
 *  POST /api/pairs/:id/probe  -> price ONE pair's ladder now, returning its fresh
 *                                verdict (the dashboard's per-pair "Re-probe")
 *  POST /api/scan             -> force a scan now
 *  POST /api/start|stop       -> scan loop control
 *  POST /api/auto             -> { on: bool }
 *  POST /api/trade            -> { index } executes opportunity at `index` of latest scan
 *  POST /api/research         -> { query } one server-side Exa web search for the
 *                                research card (EXA_API_KEY stays in the process)
 *  GET  /api/signals          -> external signal hints + provider screener rows
 *  POST /api/signals/ingest   -> push a signal in (providers that deliver)
 *  POST /mcp                  -> MCP JSON-RPC (same tools as `node src/mcp.js`)
 *  GET  /api/events           -> Server-Sent Events stream
 */
export function startServer({ bot, port, token = '', host = '127.0.0.1', remote = false }) {
  if (remote && !token) throw new Error('Remote dashboard requires DASH_TOKEN; refusing to expose worker status and controls publicly');
  const sseClients = new Set();
  const phantomSignChallenges = new Map();
  // Per-IP timestamps of self-service member registrations (POST /pool/register).
  // Bounded: a public endpoint that keeps a Map per caller must not grow forever.
  const registerHits = new Map();
  // Constant-time token comparison — no timing side-channel on the secret.
  const tokenOk = (given) =>
    token && crypto.timingSafeEqual(
      Buffer.from(crypto.createHash('sha256').update(given ?? '').digest()),
      Buffer.from(crypto.createHash('sha256').update(token).digest()),
    );
  const sessionCookieName = 'apexco_session';
  const sessionTtlMs = 12 * 60 * 60 * 1000;
  const sessionSignature = (issuedAt) => crypto.createHmac('sha256', token)
    .update('apexco-dashboard-session:' + issuedAt).digest('hex');
  const validSession = (req) => {
    const cookies = String(req.headers.cookie || '').split(';');
    const item = cookies.map((part) => part.trim()).find((part) => part.startsWith(sessionCookieName + '='));
    if (!item) return false;
    const value = item.slice(sessionCookieName.length + 1);
    const dot = value.indexOf('.');
    if (dot < 1) return false;
    const issuedAt = value.slice(0, dot);
    const signature = value.slice(dot + 1);
    const age = Date.now() - Number(issuedAt);
    if (!/^\d{13}$/.test(issuedAt) || !Number.isFinite(age) || age < 0 || age > sessionTtlMs || !/^[a-f0-9]{64}$/.test(signature)) return false;
    const expected = sessionSignature(issuedAt);
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  };
  const secureRequest = (req) => req.socket?.encrypted === true
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  const operatorCookieName = 'apexco_operator_access';
  const operatorEmailAllowlist = String(process.env.APEXCO_OPERATOR_EMAIL || '').trim().toLowerCase();
  const sameOriginRequest = (req) => {
    const origin = String(req.headers.origin || '');
    if (!origin) return false;
    try { return new URL(origin).host === String(req.headers.host || '').toLowerCase(); }
    catch { return false; }
  };
  const cookieValue = (req, name) => {
    const item = String(req.headers.cookie || '').split(';').map((part) => part.trim())
      .find((part) => part.startsWith(name + '='));
    return item ? item.slice(name.length + 1) : '';
  };
  const getOperatorIdentity = async (req) => {
    if (!operatorEmailAllowlist) return null;
    const accessToken = cookieValue(req, operatorCookieName);
    if (!accessToken) return null;
    let supabaseUrl = String(process.env.SUPABASE_URL || '').trim();
    while (supabaseUrl.endsWith('/')) supabaseUrl = supabaseUrl.slice(0, -1);
    const apiKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!supabaseUrl || !apiKey) return null;
    try {
      const response = await fetch(supabaseUrl + '/auth/v1/user', {
        headers: { apikey: apiKey, Authorization: 'Bearer ' + accessToken },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return null;
      const user = await response.json();
      const email = String(user.email || '').trim().toLowerCase();
      if (!user.id || email !== operatorEmailAllowlist || !user.email_confirmed_at) return null;
      return { id: user.id, email };
    } catch { return null; }
  };
  // Local exemption: the owner's browser on this PC needs no token. Requires
  // BOTH a loopback socket AND a localhost Host header — a LAN device cannot
  // fake the socket, and tunnel traffic (cloudflared) carries a tunnel Host,
  // so remote requests always need the token.
  const isLocal = (req) => {
    const ra = req.socket?.remoteAddress ?? '';
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const host = (req.headers.host ?? '').split(':')[0];
    return loopback && (host === 'localhost' || host === '127.0.0.1');
  };
  const authed = (req) =>
    !token || isLocal(req) || validSession(req) || tokenOk(req.headers['x-dash-token'] ?? '');
  const unsub = bot.on((event) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  });

  const json = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(body);
  };

  const readBody = (req, maxBytes = 1e5) => new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > maxBytes) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    // Enforce non-API legacy-surface lockdown before any route handler can run.
    // The main API guard below remains after authentication for /api routes.
    if (!p.startsWith('/api/') && !isSolanaOnlyApiRequestAllowed(req.method, p)) {
      return json(res, 423, {
        ok: false,
        status: 'locked',
        liveOrderSent: false,
        signingEnabled: false,
        transfersEnabled: false,
        error: 'This endpoint is disabled in the Solana-only paper release.',
      });
    }

    if (p === '/auth/login' && req.method === 'POST') {
      if (!secureRequest(req)) return json(res, 426, { ok: false, error: 'HTTPS is required to sign in securely. Open the dashboard using its HTTPS address.' });
      if (!token) return json(res, 503, { ok: false, error: 'Dashboard login is not configured (DASH_TOKEN is missing).' });
      let body = {};
      try { body = await readBody(req, 4096); } catch { return json(res, 400, { ok: false, error: 'Invalid login request.' }); }
      if (!tokenOk(String(body.token || ''))) return json(res, 401, { ok: false, error: 'Incorrect dashboard token.' });
      const issuedAt = String(Date.now());
      const value = issuedAt + '.' + sessionSignature(issuedAt);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Set-Cookie': sessionCookieName + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + Math.floor(sessionTtlMs / 1000),
      });
      return res.end(JSON.stringify({ ok: true, expiresIn: Math.floor(sessionTtlMs / 1000) }));
    }
    if (p === '/auth/operator/login' && req.method === 'POST') {
      if (!secureRequest(req) || !sameOriginRequest(req)) return json(res, 403, { ok: false, error: 'Secure same-origin sign-in is required.' });
      if (!operatorEmailAllowlist) return json(res, 503, { ok: false, error: 'Operator sign-in is not configured. Set APEXCO_OPERATOR_EMAIL on the dashboard service.' });
      let body = {};
      try { body = await readBody(req, 8192); } catch { return json(res, 400, { ok: false, error: 'Invalid sign-in request.' }); }
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!email || !password || email !== operatorEmailAllowlist) return json(res, 401, { ok: false, error: 'This account is not on the APEXCO operator allowlist.' });
      let supabaseUrl = String(process.env.SUPABASE_URL || '').trim();
      while (supabaseUrl.endsWith('/')) supabaseUrl = supabaseUrl.slice(0, -1);
      const apiKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
      if (!supabaseUrl || !apiKey) return json(res, 503, { ok: false, error: 'Supabase Auth server configuration is missing.' });
      try {
        const response = await fetch(supabaseUrl + '/auth/v1/token?grant_type=password', {
          method: 'POST',
          headers: { apikey: apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
          signal: AbortSignal.timeout(10000),
        });
        const result = await response.json().catch(() => ({}));
        const user = result.user || {};
        if (!response.ok || !result.access_token || String(user.email || '').toLowerCase() !== operatorEmailAllowlist || !user.email_confirmed_at) {
          return json(res, 401, { ok: false, error: 'Supabase sign-in failed. Check the operator account and confirmed email.' });
        }
        const maxAge = Math.max(60, Math.min(3600, Number(result.expires_in) || 3600));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': operatorCookieName + '=' + encodeURIComponent(result.access_token) + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge,
        });
        return res.end(JSON.stringify({ ok: true, operator: { id: user.id, email: user.email }, expiresIn: maxAge }));
      } catch (error) {
        return json(res, 503, { ok: false, error: 'Supabase Auth could not be reached: ' + String(error?.message || error).slice(0, 120) });
      }
    }
    if (p === '/auth/operator/status' && req.method === 'GET') {
      const operator = await getOperatorIdentity(req);
      return json(res, 200, { ok: true, authenticated: Boolean(operator), operator: operator || null, configured: Boolean(operatorEmailAllowlist) });
    }
    if (p === '/auth/operator/logout' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Set-Cookie': operatorCookieName + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
      });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (p === '/auth/logout' && req.method === 'POST') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Set-Cookie': sessionCookieName + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Authenticate and enforce the read-only API allowlist before any API
    // handler (including the early SSE handlers) can return a response.
    if (p.startsWith('/api/') && !authed(req)) {
      return json(res, 401, { error: 'Unauthorized — sign in using the dashboard token' });
    }
    if (p.startsWith('/api/') && !isSolanaOnlyApiRequestAllowed(req.method, p)) {
      return json(res, 423, {
        ok: false,
        status: 'locked',
        liveOrderSent: false,
        signingEnabled: false,
        transfersEnabled: false,
        error: 'This endpoint belongs to the deferred legacy runtime. The Solana Devnet route and atomic simulation pipeline is not yet release-ready.',
      });
    }

    if (p === '/api/events' && remote) {
      if (!authed(req)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Unauthorized'); }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*',
      });
      let closed = false;
      const sendStatus = async () => {
        try {
          const worker = await readRemoteWorker();
          if (!closed) res.write('data: ' + JSON.stringify({ type: 'worker-status', worker }) + String.fromCharCode(10, 10));
        } catch (error) {
          if (!closed) res.write('data: ' + JSON.stringify({ type: 'worker-status-error', error: String(error?.message || error).slice(0, 160) }) + String.fromCharCode(10, 10));
        }
      };
      void sendStatus();
      const timer = setInterval(() => { void sendStatus(); }, 15000);
      req.on('close', () => { closed = true; clearInterval(timer); });
      return;
    }

    if (p === '/api/events') {
      if (!authed(req)) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Unauthorized — sign in using the dashboard token'); }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache',
        Connection: 'keep-alive', 'Access-Control-Allow-Origin': '*',
      });
      res.write(`data: ${JSON.stringify({ type: 'hello', at: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    try {
      // Public liveness probe for Render — keep this independent of worker readiness.
      if (p === '/healthz') return json(res, 200, { ok: true, uptime: Math.round(process.uptime()), at: new Date().toISOString() });

      // Sanitized read-only worker readiness probe for external monitoring.
      // Never expose worker IDs, errors, credentials, or dashboard state here.
      if (p === '/worker-healthz') {
        const worker = await readRemoteWorker();
        const heartbeatFresh = Boolean(worker?.status === 'running' && worker.heartbeatFresh);
        return json(res, heartbeatFresh ? 200 : 503, {
          ok: heartbeatFresh,
          heartbeatFresh: Boolean(worker?.heartbeatFresh),
          heartbeatAgeMs: Number.isFinite(worker?.heartbeatAgeMs) ? worker.heartbeatAgeMs : null,
          at: new Date().toISOString(),
        });
      }

      // ---- Helius push: instant deposit confirmation (DEPOSITS.md) ----
      // Helius POSTs an ENHANCED delivery here the moment a transfer touches
      // the pool wallet, so a deposit credits in ~1s instead of waiting for
      // the 60s poller. Outside /api/ (Helius has no dashboard token) but NOT
      // public: it demands the HELIUS_WEBHOOK_AUTH shared secret in the
      // Authorization header — fail-closed (404 when unconfigured, so the
      // endpoint's existence isn't even advertised) because an unauthenticated
      // caller could otherwise forge deposits into the ledger.
      // Fast-ack pattern (Helius wants 200 within ~1s, retries non-2xx 3×):
      // auth + parse synchronously, credit asynchronously; the 60s poller
      // remains the backstop, and both paths dedupe by signature, so a slow or
      // failed background credit is recovered — just later — never doubled.
      if (remote && p === '/hooks/helius') return json(res, 404, { error: 'Not found' });
      if (p === '/hooks/helius' && req.method === 'POST') {
        const secret = bot.config.pool?.heliusAuth || '';
        if (!secret || !bot.pool) return json(res, 404, { error: 'Not found' });
        const given = String(req.headers.authorization ?? '');
        const ok = given.length === secret.length && crypto.timingSafeEqual(
          Buffer.from(crypto.createHash('sha256').update(given).digest()),
          Buffer.from(crypto.createHash('sha256').update(secret).digest()),
        );
        if (!ok) return json(res, 401, { error: 'unauthorized' });
        let payload;
        try { payload = await readBody(req, 5e6); } catch { return json(res, 400, { error: 'invalid JSON' }); }
        const list = Array.isArray(payload) ? payload : [payload];
        if (!list.length) return json(res, 200, { ok: true, scanned: 0 });
        // Ack now, credit in the background: never hold Helius's 1s budget on
        // RPC reads. Errors surface as pool-error events; the poller catches
        // anything this pass missed (same signatures, same ledger).
        bot.heliusWebhook(list)
          .then((r) => { if (r.credited.length || r.pending.length) bot.emit({ type: 'helius-confirmed', credited: r.credited.length, parked: r.pending.length }); })
          .catch((e) => bot.emit({ type: 'pool-error', error: `helius: ${String(e.message || e).slice(0, 160)}` }));
        return json(res, 200, { ok: true, accepted: list.length });
      }
      // Authenticated, read-only CEX paper results shared by sibling processes.
      if (p === '/api/scalp-results' && req.method === 'GET') {
        const resultsPath = process.env.CEX_SCALP_RESULTS_PATH || '/tmp/apexco-cex-scalp-results.json';
        try {
          const data = JSON.parse(fs.readFileSync(resultsPath, 'utf8'));
          if (!data || !Array.isArray(data.results)) throw new Error('invalid_results_store');
          return json(res, 200, { ok: true, paperOnly: true, liveOrderSent: false,
            generatedAt: data.generatedAt || null, results: data.results.slice(-30) });
        } catch (error) {
          if (error?.code === 'ENOENT') return json(res, 200, {
            ok: true, paperOnly: true, liveOrderSent: false, generatedAt: null, results: [],
          });
          return json(res, 503, { ok: false, paperOnly: true, error: 'Paper results are temporarily unavailable.' });
        }
      }

      // Safe-mode agent control plane. These endpoints only expose registry
      // status and enqueue allowlisted evaluation/draft/read jobs; they never
      // approve, sign, transfer, execute or publish.
      if (p === '/api/agents/activity' && req.method === 'GET') {
        try {
          const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 50)));
          const activity = await new SupabaseAgentStore().getRecentActivity({ limit });
          return json(res, 200, { ok: true, ...activity });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }

      if (p === '/api/agents/opportunities' && req.method === 'GET') {
        try {
          const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 25)));
          const opportunities = await new SupabaseAgentStore().getRecentOpportunities({ limit });
          return json(res, 200, { ok: true, opportunities });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }

      if (p === '/api/agents/treasury' && req.method === 'GET') {
        try {
          const snapshot = await new SupabaseAgentStore().getLatestTreasurySnapshot();
          if (!snapshot) return json(res, 200, { ok: true, snapshot: null, mode: 'read_only', signingEnabled: false, transfersEnabled: false });
          return json(res, 200, {
            ok: true,
            snapshot: {
              id: snapshot.id, commitment: snapshot.commitment, slot: snapshot.slot,
              solLamports: snapshot.sol_lamports, tokens: snapshot.tokens,
              observedAt: snapshot.observed_at, mode: snapshot.mode,
            },
            signingEnabled: false, transfersEnabled: false,
          });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }

      if (p === '/api/agents/approvals' && req.method === 'GET') {
        try {
          const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 25)));
          const queues = await new SupabaseAgentStore().getApprovalQueues({ limit });
          const operator = await getOperatorIdentity(req);
          return json(res, 200, {
            ok: true,
            ...queues,
            operatorAuthenticated: Boolean(operator),
            operator: operator || null,
            approvalActionsEnabled: Boolean(operator),
            reason: operator ? 'Approvals record a human decision only; trades are never executed and social posts are never published by approval.' : 'Sign in with the allowlisted Supabase operator account to enable audited decisions.',
          });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 200) });
        }
      }

      if (p === '/api/agents/approvals/decision' && req.method === 'POST') {
        if (!secureRequest(req) || !sameOriginRequest(req)) return json(res, 403, { ok: false, error: 'Secure same-origin request required.' });
        const operator = await getOperatorIdentity(req);
        if (!operator) return json(res, 403, { ok: false, error: 'A verified, allowlisted Supabase operator session is required.' });
        let body;
        try { body = await readBody(req, 8192); } catch { return json(res, 400, { ok: false, error: 'Invalid decision request.' }); }
        const targetType = String(body.targetType || '');
        const decision = String(body.decision || '');
        const targetId = String(body.targetId || '');
        const idempotencyKey = String(req.headers['idempotency-key'] || '').trim();
        if (body.confirm !== true || !['trade_proposal','social_draft'].includes(targetType)
            || !['approve','reject'].includes(decision)
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetId)
            || !/^[A-Za-z0-9._:-]{12,180}$/.test(idempotencyKey)) {
          return json(res, 400, { ok: false, error: 'Explicit confirmation, valid target, decision and idempotency key are required.' });
        }
        try {
          const result = await remoteSupabase('rpc/apexco_record_approval', {
            method: 'POST',
            body: JSON.stringify({
              p_target_type: targetType,
              p_target_id: targetId,
              p_decision: decision,
              p_operator_id: operator.id,
              p_operator_email: operator.email,
              p_idempotency_key: idempotencyKey,
            }),
          });
          const outcome = result && typeof result === 'object' ? result : {};
          return json(res, outcome.ok ? 200 : 409, {
            ...outcome,
            executionAttempted: false,
            signingEnabled: false,
            transfersEnabled: false,
            socialPublishingTriggered: false,
          });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 220) });
        }
      }

      if (p === '/api/agents/status' && req.method === 'GET') {
        const required = ['AUTO_TRADE', 'CEX_AUTO_TRADE', 'TELEGRAM_COMMANDS'];
        const unsafeSwitches = required.filter((key) => String(process.env[key] ?? '') !== '0');
        return json(res, 200, {
          ok: true,
          agentCount: AGENT_REGISTRY.length,
          agents: AGENT_REGISTRY.map(({ id, name, role }) => ({ id, name, role })),
          mode: 'proposal_only',
          tradeApproval: 'manual',
          treasury: 'read_only',
          socialPublishing: 'approval_required',
          safetyStatus: unsafeSwitches.length ? 'blocked' : 'safe',
          unsafeOrMissingSwitches: unsafeSwitches,
          signingEnabled: false,
          transfersEnabled: false,
          autoExecutionEnabled: false,
          socialPublishingEnabled: false,
          durableQueueRequiresMigration: false,
          dedicatedWorkerRequired: false,
          processingMode: 'on_demand_one_job_per_request',
          queueRequiresSupabaseMigration: false,
          worker: await (async () => {
            try {
              const row = await new SupabaseAgentStore().getLatestWorker();
              if (!row) return { status: "not_seen", heartbeatFresh: false };
              const ageMs = Math.max(0, Date.now() - Date.parse(row.last_heartbeat_at));
              return { ...row, heartbeatAgeMs: ageMs, heartbeatFresh: Number.isFinite(ageMs) && ageMs <= 45_000 };
            } catch (error) {
              return { status: "unavailable", error: String(error?.message || error).slice(0, 160) };
            }
          })(),
        });
      }
      if (p === '/api/agents/workflows/proposal' && req.method === 'POST') {
        let body;
        try { body = await readBody(req, 100_000); } catch { return json(res, 400, { ok: false, error: 'Invalid JSON request.' }); }
        if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
          return json(res, 400, { ok: false, error: 'A proposal workflow payload object is required.' });
        }
        const suppliedKey = String(req.headers['idempotency-key'] || '').trim();
        const idempotencyKey = suppliedKey.slice(0, 180) || ('proposal-workflow-' + crypto.randomUUID());
        const correlationId = crypto.createHash('sha256').update(idempotencyKey).digest('hex');
        try {
          const store = new SupabaseAgentStore();
          const job = await store.enqueueJob('workflow.proposal', { ...body.payload, correlationId }, idempotencyKey);
          if (!job?.id) return json(res, 502, { ok: false, error: 'Proposal workflow was not queued.' });
          return json(res, 202, {
            ok: true, queued: true, workflowId: correlationId,
            jobId: job.id, jobType: 'workflow.proposal',
            status: job.status || 'queued', executionAttempted: false,
          });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 240) });
        }
      }

      if (p === '/api/agents/jobs' && req.method === 'POST') {
        let body;
        try { body = await readBody(req, 100_000); } catch { return json(res, 400, { ok: false, error: 'Invalid JSON request.' }); }
        const allowed = new Set(AGENT_JOB_TYPES);
        const jobType = String(body.jobType || '');
        if (!allowed.has(jobType)) return json(res, 400, { ok: false, error: 'Unsupported safe-mode agent job type.' });
        if (!body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) return json(res, 400, { ok: false, error: 'A JSON object payload is required.' });
        try {
          const store = new SupabaseAgentStore();
          const suppliedKey = String(req.headers['idempotency-key'] || '').trim();
          const idempotencyKey = suppliedKey.slice(0, 180) || ('dashboard-agent-' + crypto.randomUUID());
          const job = await store.enqueueJob(jobType, body.payload, idempotencyKey);
          if (!job?.id) return json(res, 502, { ok: false, error: 'Agent job was not queued.' });
          return json(res, 202, { ok: true, queued: true, jobId: job.id, jobType, status: job.status || 'queued' });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 240) });
        }
      }

      // Free-tier fallback: process at most one durable agent job per authenticated
      // request. This is on-demand only, not a continuously running worker.
      if (p === '/api/agents/process-one' && req.method === 'POST') {
        if (process.env.APEXCO_AGENT_CLUSTER_ENABLED !== '1') {
          return json(res, 423, { ok: false, status: 'disabled', error: 'Agent processing is disabled by configuration.' });
        }
        try {
          const { processOneAgentJob } = await import('./agents/agent-once.js');
          const result = await processOneAgentJob();
          return json(res, 200, { ok: true, ...result });
        } catch (error) {
          return json(res, 503, { ok: false, error: String(error?.message || error).slice(0, 240) });
        }
      }

      if (p.startsWith('/api/') && remote) {
        if (p === '/api/keys/check' && req.method === 'GET') {
          // Credential verification must run inside the scanner worker, where
          // the exchange credentials actually live. The dashboard only queues
          // a read-only probe and retrieves its sanitized result.
          try {
            const worker = await readRemoteWorker();
            if (!worker || worker.status !== 'running' || !worker.heartbeatFresh) {
              return json(res, 503, {
                ok: false, readOnly: true, workerConnected: false,
                error: 'Exchange worker is offline or its heartbeat is stale. No credential check was run.',
              });
            }
            const commandIdempotency = 'dashboard-credential-check-' + crypto.randomUUID();
            const queued = await enqueueRemoteCommand(
              'refresh_status', req, { action: 'credential_check', requestedAt: new Date().toISOString() },
              commandIdempotency,
            );
            if (!queued?.id) return json(res, 502, { ok: false, readOnly: true, workerConnected: true, error: 'Credential check could not be queued.' });

            const deadline = Date.now() + 28000;
            while (Date.now() < deadline) {
              const rows = await remoteSupabase(
                'apexco_commands?id=eq.' + encodeURIComponent(queued.id) + '&select=id,status,result,error&limit=1',
              );
              const command = Array.isArray(rows) ? rows[0] : null;
              if (!command) return json(res, 502, { ok: false, readOnly: true, workerConnected: true, error: 'Worker command disappeared before completion.' });
              if (command.status === 'succeeded') {
                if (command.result?.type !== 'credential_check' || command.result?.readOnly !== true) {
                  return json(res, 502, { ok: false, readOnly: true, workerConnected: true, error: 'Worker returned an unexpected credential-check result.' });
                }
                return json(res, 200, { ...command.result, workerConnected: true, workerId: worker.worker_id });
              }
              if (['failed', 'dead'].includes(command.status)) {
                return json(res, 502, {
                  ok: false, readOnly: true, workerConnected: true,
                  error: String(command.error || 'Worker credential check failed').slice(0, 240),
                });
              }
              await new Promise((resolve) => setTimeout(resolve, 500));
            }
            return json(res, 504, {
              ok: false, readOnly: true, workerConnected: true, queued: true,
              error: 'Worker did not complete the read-only credential check before the dashboard timeout.',
            });
          } catch (error) {
            return json(res, 503, { ok: false, readOnly: true, workerConnected: false, error: String(error?.message || error).slice(0, 220) });
          }
        }
        if (p === '/api/state' && req.method === 'GET') {
          const worker = await readRemoteWorker();
          if (!worker?.details?.snapshot) {
            return json(res, 503, {
              ok: false,
              error: 'Scanner worker has not published a dashboard snapshot yet',
              worker: worker ? {
                id: worker.worker_id,
                status: worker.status,
                lastHeartbeatAt: worker.last_heartbeat_at,
                lastScanAt: worker.last_scan_at,
              } : null,
            });
          }
          return json(res, 200, {
            ...worker.details.snapshot,
            worker: {
              id: worker.worker_id,
              status: worker.effectiveStatus,
              recordedStatus: worker.status,
              heartbeatFresh: worker.heartbeatFresh,
              heartbeatAgeMs: worker.heartbeatAgeMs,
              lastHeartbeatAt: worker.last_heartbeat_at,
              lastScanAt: worker.last_scan_at,
              lastScanOk: worker.last_scan_ok,
              lastError: worker.last_error,
            },
            paperTrading: worker.details.paperTrading ?? null,
            atomicSimulation: worker.details.atomicSimulation ?? null,
          });
        }
        if (p === '/api/execution-mode' && req.method === 'GET') {
          const worker = await readRemoteWorker();
          const lastSimulation = worker?.details?.atomicSimulation?.lastResult || null;
          const paperTradingAvailable = worker?.details?.paperTrading?.enabled === true;
          const devnetSimulationReady = ['paper_simulation_recorded', 'verified_simulation_not_counted', 'ledger_persistence_failed']
            .includes(lastSimulation?.status);
          return json(res, 200, {
            ok: true,
            defaultMode: 'monitor_only',
            paperTradingAvailable,
            devnetSimulationReady,
            liveTradingAvailable: false,
            liveExecutionEnabled: false,
            walletSigningEnabled: false,
            transfersEnabled: false,
            atomicSimulationStatus: lastSimulation?.status || 'not_run',
            reason: paperTradingAvailable
              ? 'Devnet simulation-only paper ledger is active. No transaction is signed or submitted; Mainnet remains locked.'
              : (lastSimulation?.reason || 'The opt-in unsigned PumpSwap builder is connected. A deployed APEXCO Devnet program, configured public wallet and successful RPC simulation are still required.'),
          });
        }
        if (req.method === 'GET' && p === '/api/paper-trade/status') {
          const commandId = String(url.searchParams.get('commandId') || '').trim();
          if (!/^[0-9a-f-]{20,80}$/i.test(commandId)) {
            return json(res, 400, { ok: false, error: 'A valid paper commandId is required.' });
          }
          const rows = await remoteSupabase(
            'apexco_commands?id=eq.' + encodeURIComponent(commandId) + '&select=id,command,status,result,error,updated_at&limit=1',
          );
          const command = Array.isArray(rows) ? rows[0] : null;
          if (!command || command.command !== 'paper_cycle') {
            return json(res, 404, { ok: false, error: 'Paper cycle command not found.' });
          }
          return json(res, 200, {
            ok: true,
            mode: 'paper',
            liveOrderSent: false,
            commandId: command.id,
            status: command.status,
            result: command.status === 'succeeded' ? command.result : null,
            error: ['failed', 'dead'].includes(command.status) ? String(command.error || 'Paper cycle failed').slice(0, 240) : null,
            updatedAt: command.updated_at || null,
          });
        }
        if (req.method === 'POST' && p === '/api/paper-trade') {
          const queued = await enqueueRemoteCommand('paper_cycle', req, { scenario: 'normal' });
          if (!queued?.id) return json(res, 502, { ok: false, error: 'Paper cycle was not queued' });
          return json(res, 202, { ok: true, mode: 'paper', liveOrderSent: false, queued: true, command: queued.command, commandId: queued.id, status: queued.status });
        }
        if (req.method === 'POST' && ['/api/scan', '/api/start', '/api/stop'].includes(p)) {
          const command = p === '/api/scan' ? 'scan_once' : (p === '/api/start' ? 'resume_scanner' : 'pause_scanner');
          const queued = await enqueueRemoteCommand(command, req);
          if (!queued?.id) return json(res, 502, { ok: false, error: 'Command was not queued' });
          return json(res, 202, { ok: true, queued: true, command: queued.command, commandId: queued.id, status: queued.status });
        }
        return json(res, 501, {
          ok: false,
          error: 'This dashboard action is not connected to the remote worker yet. No local bot action was performed.',
        });
      }
      if (p === '/api/state' && req.method === 'GET') {
        // The dashboard's sizing panel shows the wallet balance, so the poll is
        // what keeps that read warm: the very first poll after a boot pays for
        // it (one RPC read, so the panel is never empty), later ones don't.
        await bot.warmWalletBalance({ awaitFirst: true });
        return json(res, 200, bot.snapshot());
      }

      // Credential check: "are these exchange keys right, and what can they
      // do?" answered with READ-ONLY signed calls only (the account snapshot),
      // so an operator can confirm credentials on a new venue without placing
      // an order. Token-gated like every other /api route, and the response
      // never carries key material — only which env names are missing, the
      // account's own permission flags and its non-zero balances.
      // Cross-venue floors at runtime. netBps on a row is already net of BOTH
      // taker fees, so lowering these lets thin (but real) spreads qualify once
      // a second venue is keyed. Persisted in memory.json by the bot, which is
      // what makes it usable on a deployment whose env vars never took effect.
      if (p === '/api/cex/floors' && req.method === 'GET') {
        return json(res, 200, { ok: true, ...bot.cexFloors() });
      }
      if (p === '/api/cex/floors' && req.method === 'POST') {
        try {
          return json(res, 200, { ok: true, ...bot.setCexFloors(await readBody(req)) });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e?.message || e).slice(0, 200) });
        }
      }

      // Read-only environment audit: which venue key NAMES this process actually
      // has, which are empty, and which look like a typo of an expected name.
      if (p === '/api/env/diag' && req.method === 'GET') {
        try {
          const { envKeyAudit } = await import('./venue-exec.js');
          return json(res, 200, { ok: true, ...envKeyAudit() });
        } catch (e) {
          return json(res, 500, { ok: false, error: String(e?.message || e).slice(0, 300) });
        }
      }

      if (p === '/api/keys/check' && req.method === 'GET') {
        try {
          const { credentialCheck } = await import('./venue-exec.js');
          return json(res, 200, await credentialCheck());
        } catch (e) {
          return json(res, 502, { ok: false, readOnly: true, error: String(e?.message || e).slice(0, 300) });
        }
      }

      // Force a signed-call re-probe. The sweep caches signing health for
      // SIGNING_CHECK_SEC (default 300s), so a key that just landed in the env
      // would otherwise read "NO KEYS" on the dashboard for minutes. Returns the
      // per-venue verdict plus the key-presence list this PROCESS actually sees.
      if (p === '/api/signing/refresh' && req.method === 'POST') {
        try {
          await bot._refreshSigningHealth(true);
          const { credentialCheck } = await import('./venue-exec.js');
          const check = await credentialCheck();
          // Names only, never values: this is what answers "I set it in the
          // dashboard, why doesn't the bot see it?" — a typo or a variable set on
          // a different service shows up here as a near-miss name.
          const envNames = Object.keys(process.env)
            .filter((k) => /^(MEXC|BINANCE)_/i.test(k))
            .sort();
          const { envKeyAudit } = await import('./venue-exec.js');
          return json(res, 200, {
            ok: true,
            envNames,
            // Names and shapes only — this is the "I set it, why isn't it seen?"
            // answer, including the lookalike-name case the prefix filter hides.
            keyAudit: envKeyAudit(),
            signing: bot.signingView(),
            keys: (check.venues ?? [])
              .filter((v) => v.wired || v.keysPresent)
              .map((v) => ({
                id: v.id,
                keysPresent: v.keysPresent,
                ok: v.ok,
                missingKeys: v.missingKeys,
                error: v.error ? String(v.error).slice(0, 200) : null,
              })),
          });
        } catch (e) {
          return json(res, 502, { ok: false, error: String(e?.message || e).slice(0, 300) });
        }
      }

      // ---- Web research (Exa) ----
      // Query in, results out (title, source url, published date, author and the
      // query-relevant highlight passages). The Exa client is built from
      // EXA_API_KEY inside src/research.js, so the key never crosses this
      // boundary — the browser only ever sees this JSON. Loaded lazily: a
      // checkout without `npm install` keeps the bot running and gets the exact
      // install command back instead of crashing the whole process at boot.
      if (p === '/api/research' && req.method === 'POST') {
        let body;
        try { body = await readBody(req); } catch { return json(res, 400, { ok: false, error: 'invalid JSON' }); }
        let research;
        try {
          research = await import('./research.js');
        } catch (e) {
          const missing = e?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find (package|module)/.test(String(e?.message ?? e));
          return json(res, missing ? 503 : 500, {
            ok: false,
            kind: missing ? 'not-installed' : 'error',
            error: missing
              ? 'exa-js is not installed — run `npm install` in the repo root (Apexco/package.json declares it), then restart the bot.'
              : `research module failed to load: ${String(e?.message ?? e).slice(0, 200)}`,
          });
        }
        try {
          const out = await research.searchWeb(body.query, { numResults: body.numResults });
          return json(res, 200, { ok: true, ...out, at: new Date().toISOString() });
        } catch (e) {
          // 503 (no key) / 400 (bad query) / 429 (Exa rate limit) / 502 (Exa or
          // network failure) — never 401, which this dashboard reserves for its
          // own DASH_TOKEN lock screen.
          return json(res, Number(e?.status) || 502, {
            ok: false,
            kind: e?.name === 'ResearchError' ? 'research' : 'error',
            error: String(e?.message ?? e).slice(0, 300),
          });
        }
      }

      // ---- MCP (Model Context Protocol) over HTTP ----
      // The same tool surface the stdio transport serves (src/mcp.js), spoken
      // over JSON-RPC. Gated by the SAME DASH_TOKEN as the dashboard, because
      // these tools can move real money when MCP_ALLOW_TRADE=1.
      if (p === '/mcp' && req.method === 'POST') {
        const { mcpHttpHandler } = await import('./mcp.js');
        const handler = mcpHttpHandler({
          bot,
          allowTrade: Boolean(bot.config.mcp?.allowTrade),
          authed: (req) => authed(req),
        });
        return handler(req, res);
      }

      // ---- External signals: the hub's REST surface ----
      // Read the current hints and the provider screener rows.
      if (p === '/api/signals' && req.method === 'GET') {
        return json(res, 200, { ok: true, signals: bot.signalsView(), screener: bot.screenerView().slice(0, 100) });
      }
      // Push a signal in (providers that deliver instead of being polled).
      // The body is the normalized signal shape; a hint still only reorders
      // the rotation, it can never authorise a trade.
      if (p === '/api/signals/ingest' && req.method === 'POST') {
        const body = await readBody(req);
        const list = Array.isArray(body) ? body : [body];
        const out = [];
        for (const s of list) {
          try { out.push(bot.ingestSignal(s)); }
          catch (e) { out.push({ ok: false, error: String(e.message || e).slice(0, 140) }); }
        }
        return json(res, 200, { ok: true, accepted: out.length, results: out });
      }

      // ---- Multi-user pool (DEPOSITS.md Phase 1: share ledger) ----
      if (p === '/api/pool' && req.method === 'GET') {
        return json(res, 200, bot.pool
          ? {
            enabled: true,
            helius: { configured: Boolean(bot.config.pool?.heliusAuth && bot.config.pool?.heliusUrl), url: bot.config.pool?.heliusUrl || null },
            pollSec: bot.config.pool?.pollSec ?? 60,
            file: bot.config.pool?.file || null,
            fileRequested: bot.config.pool?.requestedFile || null,
            depositAddress: bot.poolAddress(),
            ...bot.pool.summary(),
          }
          : { enabled: false, helius: { configured: false, url: null }, pollSec: bot.config.pool?.pollSec ?? 60 });
      }
      // Intentional 404 to the pool endpoint so an unauthenticated/bare browser
      // request never learns whether a pool exists. This is the operator's page
      // only: /pool/ (no .html) returns 404, while /pool.html is served as the
      // operator's pool management page and /pool/member is the public member
      // position page (both served as static assets below).
      if (p === '/pool/' || p === '/pool') return json(res, 404, { error: 'Not found' });
      // Public member position lookup — deliberately OUTSIDE the /api/ gate
      // (deposits are made by people who have no DASH_TOKEN; the deposit code
      // itself is the bearer handle, per DEPOSITS.md's invite-only trust model).
      // Scoped to the ONE code asked for: never the roster, never the parked
      // deposits, never operator state. Unknown code -> 404, no enumeration
      // hint beyond "no member".
      // Public self-service registration: the member portal ISSUES a code.
      //
      // Before this route existed the portal could only look a code up, so a
      // visitor without an invitation had no way in and every code had to be
      // minted by hand — which is exactly the "member page is not generating
      // an invitation code" symptom. It lives outside /api/ like /pool/member
      // (depositors have no DASH_TOKEN), creates an EMPTY bucket (no shares, no
      // money), and is rate-limited per IP because the code is a bearer handle.
      if (p === '/pool/register' && req.method === 'POST') {
        if (!bot.pool) return json(res, 404, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
          || req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        const hits = (registerHits.get(ip) || []).filter((t) => now - t < 10 * 60_000);
        // 10 per 10 min: enough for a household/office NAT (whose members share
        // one address) and for an operator testing the page, still far too few
        // to fill the ledger.
        if (hits.length >= 10) {
          return json(res, 429, { ok: false, error: 'too many codes requested from this address — try again later' });
        }
        hits.push(now);
        registerHits.set(ip, hits);
        if (registerHits.size > 5_000) {
          for (const [k, v] of registerHits) if (!v.some((t) => now - t < 10 * 60_000)) registerHits.delete(k);
        }
        let body = {};
        try { body = await readBody(req, 4_000); } catch (e) { return json(res, 400, { ok: false, error: 'invalid JSON body' }); }
        try {
          const m = bot.pool.registerMember({
            label: String(body.label || body.name || '').slice(0, 80),
            maxMembers: bot.config.pool?.maxMembers ?? 1000,
          });
          // The code IS the credential, so it is returned once, here, and never
          // listed by any public endpoint (the roster stays operator-only).
          return json(res, 201, {
            ok: true,
            code: m.code,
            label: m.label || null,
            createdAt: m.createdAt,
            depositAddress: bot.poolAddress(),
            minDepositSol: bot.pool.minDepositSol,
            lockDays: bot.pool.lockDays,
          });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }

      if (p === '/pool/member' && req.method === 'GET') {
        const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
        // A BARE /pool/member is the member portal PAGE — it is the link the
        // pool dashboard shows ("New users can also self-register at
        // /pool/member"), and it is what a member opens in a browser. Only
        // ?code=<CODE> is the lookup API. Answering the bare path with JSON
        // made every click on that link land on
        // {"ok":false,"error":"code is required"} and the portal never rendered.
        if (!code) {
          const wantsHtml = /text\/html/.test(String(req.headers.accept || ''));
          if (wantsHtml) {
            const page = path.join(__dirname, 'public', 'member.html');
            if (fs.existsSync(page)) {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              return res.end(fs.readFileSync(page));
            }
          }
          return json(res, 404, { ok: false, error: 'code is required' });
        }
        if (!bot.pool) return json(res, 404, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        // The ledger builds the whole member view (equity, cost basis,
        // withdrawable shares, deposit/withdrawal history). The raw member
        // record has none of those derived fields — reading them here (as this
        // handler once did) threw on every call and 500'd the member page.
        const view = bot.pool.memberView(code);
        if (!view) return json(res, 404, { ok: false, error: `no member ${code}` });
        return json(res, 200, {
          ok: true,
          ...view,
          pool: {
            ...view.pool,
            // Deposit logistics live on the bot config, not in the ledger.
            depositAddress: bot.poolAddress(),
            pollSec: bot.config.pool?.pollSec ?? 60,
            helius: { configured: Boolean(bot.config.pool?.heliusAuth && bot.config.pool?.heliusUrl), url: bot.config.pool?.heliusUrl || null },
          },
        });
      }
      
      // Member-initiated withdrawal request (the /pool/member page's button).
      // Same bearer-code model as GET /pool/member: the code IS the auth, so
      // no DASH_TOKEN is required. The ledger enforces the 25-day lock and one
      // pending request per member; it never moves money.
      if (p === '/pool/withdraw' && req.method === 'POST') {
        if (!bot.pool) return json(res, 404, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        const body = await readBody(req);
        try {
          const w = bot.pool.requestWithdraw(String(body.code || '').trim().toUpperCase(), body.shares ?? null);
          return json(res, 200, { ok: true, withdrawal: w });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      if (p === '/api/pool/assign' && req.method === 'POST') {
        const body = await readBody(req);
        if (!bot.pool) return json(res, 400, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        try {
          const rec = bot.pool.assignDeposit(body.signature || '', String(body.code || '').trim().toUpperCase());
          return json(res, 200, { ok: true, deposit: rec });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }
      if (p === '/api/pool/withdraw/settle' && req.method === 'POST') {
        const body = await readBody(req);
        if (!bot.pool) return json(res, 400, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        try {
          // Settle AFTER the payout tx has been sent: the ledger describes the
          // chain, it does not move money. `payoutUsd` records what was
          // actually paid, so the member sees the settled amount in USD — the
          // operator approves and settles in USD, not in a share price.
          const w = bot.pool.settleWithdraw(String(body.code || '').trim().toUpperCase(), body.id, {
            tx: body.tx ?? null,
            payoutUsd: body.payoutUsd != null && body.payoutUsd !== '' ? Number(body.payoutUsd) : null,
          });
          return json(res, 200, { ok: true, withdrawal: w });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e).slice(0, 200) });
        }

      }

      // ---- Operator: pool control on the /pool.html page ----
      if (p === '/api/pool/operations' && req.method === 'GET') {
        return json(res, 200, bot.pool ? bot.pool.operationsView() : { noLedger: true });
      }

      // Operator creates a new pool member (issues a deposit/memo code). Same
      // ledger operation as the public member-portal registration, but operator-
      // authed here so the dashboard can add users without exposing the public
      // rate-limited endpoint. The code is returned once; it is the member's
      // bearer handle and must be given to them to use as their deposit memo.
      if (p === '/api/pool/members' && req.method === 'POST') {
        if (!bot.pool) return json(res, 400, { ok: false, error: 'pool not enabled (POOL_ENABLED=1)' });
        let body = {};
        try { body = await readBody(req, 4_000); } catch { return json(res, 400, { ok: false, error: 'invalid JSON body' }); }
        try {
          const m = bot.pool.registerMember({
            label: String(body.label || body.name || '').slice(0, 80),
            maxMembers: bot.config.pool?.maxMembers ?? 1000,
          });
          return json(res, 201, {
            ok: true,
            code: m.code,
            label: m.label || null,
            createdAt: m.createdAt,
            depositAddress: bot.poolAddress ? bot.poolAddress() : null,
            minDepositSol: bot.pool.minDepositSol,
            lockDays: bot.pool.lockDays,
          });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e).slice(0, 200) });
        }
      }

      // Manual execution of a DEX↔CEX opportunity (by pair id; index fallback).
      if (p === '/api/cex/trade' && req.method === 'POST') {
        const body = await readBody(req);
        const list = bot.cexOpportunities ?? [];
        const opp = body.pair != null
          ? list.find((o) => o.pair === String(body.pair))
          : list[Number(body.index) || 0];
        if (!opp) return json(res, 404, { error: 'No CEX opportunity for that pair — run a scan first.' });
        try {
          const record = await bot.executeCexOpportunity(opp, { auto: false });
          return json(res, 200, { ok: record.status === 'confirmed', status: record.status, record });
        } catch (e) {
          return json(res, 502, { error: String(e.message || e).slice(0, 300) });
        }
      }

      if (p.startsWith('/api/pairs/') && req.method === 'POST') {
        // Pair IDs contain '/' (e.g. SOL/USDC): parse action from the end.
        const parts = p.split('/').filter(Boolean); // ['api','pairs','SOL','USDC','toggle']
        const action = parts[parts.length - 1];
        const id = decodeURIComponent(parts.slice(2, -1).join('/'));
        const pair = bot.getPair(id);
        if (!pair) return json(res, 404, { error: `Unknown pair ${id}` });
        const body = await readBody(req);
        if (action === 'toggle') {
          bot.setPairEnabled(id, !!body.enabled);
          return json(res, 200, { ok: true });
        }
        if (action === 'probe') {
          // One pair's ladder, right now: ~6 quotes, no wallet, no trade. The
          // bot refuses while a cycle/sweep owns the quote budget (409 below)
          // and re-judges retirement from the fresh quote, so a wide gap
          // reinstates a retiree immediately.
          try {
            const out = await bot.probePair(id);
            return json(res, 200, { ok: true, ...out });
          } catch (e) {
            const msg = String(e.message || e).slice(0, 200);
            const busy = /in flight|sweep is running/.test(msg);
            return json(res, busy ? 409 : 502, { ok: false, error: msg });
          }
        }
        if (action === 'amount') {
          // The size is a USD notional, so `amountUsd` is what the dashboard and
          // the API speak. `amountQuote`/`amount` stay accepted (the pair's own
          // asset — SOL for an X/SOL pair) and are converted at the live SOL
          // price, so an existing client keeps working.
          const quote = quoteAsset(pair);
          const rawUsd = body.amountUsd ?? body.usd;
          const hasUsd = rawUsd != null && rawUsd !== '';
          const rawQuote = body.amountQuote ?? body.amount;
          const hasQuote = rawQuote != null && rawQuote !== '';
          const given = hasUsd ? Number(rawUsd) : Number(rawQuote);
          if (!(given > 0)) {
            return json(res, 400, { ok: false, error: `amountUsd must be > 0 (band $${bot.sizeBand().minUsd}–$${bot.sizeBand().maxUsd}; ${quote} amounts are still accepted as amountQuote)` });
          }
          // Stored in USD (the unit the band is defined in); the response
          // reports the EFFECTIVE size, so a caller that asked for something
          // outside the band sees exactly what was stored instead of assuming.
          const stored = hasUsd
            ? bot.setPairAmount(id, given)
            : bot.setPairAmountQuote(id, given);
          return json(res, 200, {
            ok: true,
            amountUsd: stored.amountUsd,
            quote,
            amountQuote: stored.amountQuote,
            band: bot.sizeBand(),
          });
        }
        return json(res, 404, { error: 'Unknown action' });
      }

      // "Scan now" = ONE FULL SWEEP over every enabled pair's combos (paced by
      // Jupiter, capped by SWEEP_MAX_SEC). The loop's own tick only affords a
      // couple of combos, so this is the button that answers "what is the board
      // actually doing right now?" — progress streams via /api/state.sweep.
      // Fire-and-forget: the dashboard polls; nothing here blocks the loop.
      // A single rotation slice — exactly what the loop prices on one tick.
      if (p === '/api/scan/rotate' && req.method === 'POST') {
        if (bot.scanning) return json(res, 200, { ok: true, started: false, alreadyScanning: true });
        bot.scanOnce().catch(() => {});
        return json(res, 202, { ok: true, started: true, mode: 'rotate', quotes: bot._quotesPerCycle() });
      }

      if (p === '/api/scan' && req.method === 'POST') {
        const jobs = bot._scanJobs(bot.config.pairs.filter((x) => bot.enabledPairs.has(x.id))).length;
        // sweepOnce never refuses: if a loop cycle is in flight it queues the
        // sweep for the next tick, so the button always does something.
        const queued = Boolean(bot.scanning || bot._sweep);
        bot.sweepOnce().catch((e) => bot.emit({ type: 'scan-error', error: String(e.message || e).slice(0, 160) }));
        return json(res, 202, { ok: true, started: true, queued, mode: 'sweep', combos: jobs, maxSec: bot.config.sweepMaxSec ?? 120 });
      }

      // Cancel a running sweep (the rotating loop keeps its cadence).
      if (p === '/api/scan/cancel' && req.method === 'POST') {
        return json(res, 200, { ok: true, ...bot.cancelSweep() });
      }

      if (p === '/api/start' && req.method === 'POST') {
        const wasRunning = bot.running;
        bot.start();
        return json(res, 200, { ok: true, running: bot.running, alreadyRunning: wasRunning });
      }

      if (p === '/api/stop' && req.method === 'POST') {
        const wasRunning = bot.running;
        bot.stop();
        return json(res, 200, { ok: true, running: bot.running, wasRunning, sweep: bot.cancelSweep() });
      }

      if (p === '/api/auto' && req.method === 'POST') {
        bot.setAutoTrade(false);
        return json(res, 423, { ok: false, autoTrade: false, error: 'Automatic execution is disabled in the Solana-only paper release.' });
      }

      // Auto-size: size every trade at the wallet-rule amount (≤30% of the
      // balance − 0.03 SOL reserve, capped at $5) instead of the per-pair size.
      // Persisted in memory.json — the toggle survives restarts.
      if (p === '/api/sizing' && req.method === 'POST') {
        const body = await readBody(req);
        if (body.autoSize === undefined) {
          return json(res, 400, { ok: false, error: 'autoSize (true|false) is required' });
        }
        return json(res, 200, bot.setAutoSize(!!body.autoSize));
      }

      // Wallet-spend percentage at runtime: POST { pct } (1–100), or { pct: null }
      // to clear the override and fall back to WALLET_SPEND_PCT / 30%. Persisted
      // in memory.json, so it survives a redeploy — the path that works when a
      // dashboard env edit never takes effect.
      if (p === '/api/sizing/wallet-pct' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const pct = body.pct ?? body.walletSpendPct ?? null;
          return json(res, 200, { ok: true, ...bot.setWalletSpendPct(pct) });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e?.message || e).slice(0, 200) });
        }
      }

      // Runtime risk knobs, same shape as the wallet rule above: the Jito tip
      // (money paid per leg) and the global profit-floor bar (what auto-execution
      // accepts). Both persist in memory.json, which is the path that actually
      // takes effect on this deployment, and both answer with the values the next
      // cycle will use instead of a bare ack.
      if (p === '/api/knobs' && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          jitoTip: bot.jitoTipView(),
          minProfitFloor: bot.minProfitFloorView(),
          minProfitUsd: bot.minProfitUsdView(),
          walletMax: bot.walletMaxUsdView(),
          tradeAmount: bot.tradeAmountView(),
        });
      }
      if (p === '/api/knobs' && req.method === 'POST') {
        try {
          const body = await readBody(req);
          const out = { ok: true };
          let touched = 0;
          if (body.jitoTipLamports !== undefined) {
            out.jitoTip = bot.setJitoTipLamports(body.jitoTipLamports);
            touched++;
          }
          if (body.minProfitBps !== undefined) {
            out.minProfitFloor = bot.setMinProfitBps(body.minProfitBps);
            touched++;
          }
          if (body.minProfitUsd !== undefined) {
            out.minProfitUsd = bot.setMinProfitUsd(body.minProfitUsd);
            touched++;
          }
          if (body.walletMaxUsd !== undefined) {
            out.walletMax = bot.setWalletMaxUsd(body.walletMaxUsd);
            touched++;
          }
          if (body.tradeAmountUsd !== undefined) {
            out.tradeAmount = bot.setTradeAmountUsd(body.tradeAmountUsd);
            touched++;
          }
          if (!touched) throw new Error('nothing to set — pass jitoTipLamports, minProfitBps, minProfitUsd, walletMaxUsd and/or tradeAmountUsd');
          return json(res, 200, out);
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e?.message || e).slice(0, 200) });
        }
      }

      // Size planner: quote the round trip at several USD sizes and report the
      // size that makes the spread actually pay (fixed fees want size, impact
      // punishes it). Async on purpose — a plan spends ~2 quotes per ladder rung
      // and would hold the request open for many seconds on a paced client. The
      // result arrives as a `size-plan` event and as `plan` on the opportunity
      // row; `planner.planning` in /api/state shows it is still running.
      if (p === '/api/plan-size' && req.method === 'POST') {
        const body = await readBody(req);
        const id = body.pair ?? body.pairId;
        if (!id) return json(res, 400, { ok: false, error: 'pair is required' });
        if (!bot.getPair(id)) return json(res, 404, { ok: false, error: `Unknown pair ${id}` });
        if (bot._planning) return json(res, 409, { ok: false, error: 'A size plan is already running — one at a time.' });
        // leg: 'dex' (default) = Jupiter round trip; 'cex' = DEX↔Binance spread,
        // which also walks the real Binance book at each size.
        const leg = body.leg === 'cex' ? 'cex' : 'dex';
        const run = leg === 'cex' ? bot.planCexSize(id) : bot.planSize(id);
        run.catch((e) =>
          bot.emit({ type: 'size-plan-error', pair: id, error: String(e.message || e).slice(0, 200) }));
        return json(res, 202, { ok: true, started: true, pair: id, leg });
      }

      if (p === '/api/telegram/test' && req.method === 'POST') {
        const tg = bot.telegram;
        if (!tg.configured) {
          return json(res, 400, {
            ok: false,
            error: 'Not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env, then restart the bot.',
          });
        }
        const sentBefore = tg.sent;
        const failedBefore = tg.failed;
        const queued = tg.sendHealth(tgMessage.health({
          ok: true, kind: 'telegram-connection-test', downMs: 0,
          uptime: Math.round(process.uptime()),
        }));
        if (!queued) {
          return json(res, 503, {
            ok: false, error: 'Telegram health notifications are disabled.',
          });
        }
        // Await the shared in-flight drain promise until Telegram's HTTP
        // response has been processed; do not return while delivery is pending.
        await tg._drain().catch(() => {});
        const delivered = tg.sent > sentBefore;
        const failed = tg.failed > failedBefore;
        return json(res, delivered && !failed ? 200 : 502, {
          ok: delivered && !failed,
          detail: delivered && !failed
            ? 'Telegram accepted the health-only test message.'
            : `Telegram send failed: ${tg.lastError || 'no successful send was recorded'}`,
          sent: tg.sent - sentBefore, failed: tg.failed - failedBefore,
        });
      }


      // Phantom mainnet signing proof: issue a fresh mainnet blockhash and a
      // one-use Memo challenge, then verify the signed bytes locally. This
      // endpoint never calls sendTransaction/sendRawTransaction and cannot
      // submit, trade, transfer, or persist wallet credentials.
      if (p === '/api/wallet/sign-test/prepare' && req.method === 'POST') {
        let body = {};
        try { body = await readBody(req, 4096); } catch { return json(res, 400, { ok: false, error: 'Invalid signing request.' }); }
        const publicKey = String(body.publicKey || '').trim();
        let publicKeyBytes;
        try { publicKeyBytes = decodeBase58(publicKey); } catch { return json(res, 400, { ok: false, error: 'Invalid Solana public key.' }); }
        if (publicKeyBytes.length !== 32 || encodeBase58(publicKeyBytes) !== publicKey) return json(res, 400, { ok: false, error: 'Invalid Solana public key.' });
        try {
          const conn = new Connection(bot.config.rpcUrl);
          const latest = await conn.getLatestBlockhash();
          const challengeId = crypto.randomBytes(24).toString('hex');
          const memo = 'APEXCO WALLET SIGN TEST ' + challengeId;
          const challenge = { publicKey, blockhash: latest.blockhash, memo, expiresAt: Date.now() + 90_000 };
          phantomSignChallenges.set(challengeId, challenge);
          while (phantomSignChallenges.size > 50) phantomSignChallenges.delete(phantomSignChallenges.keys().next().value);
          return json(res, 200, {
            ok: true, network: 'mainnet-beta', challengeId, blockhash: latest.blockhash,
            lastValidBlockHeight: latest.lastValidBlockHeight, memo, expiresAt: challenge.expiresAt,
            broadcast: false, feeCharged: false,
          });
        } catch (error) {
          return json(res, 502, { ok: false, error: 'Could not obtain a fresh Solana mainnet blockhash: ' + String(error?.message || error).slice(0, 160) });
        }
      }
      if (p === '/api/wallet/sign-test/verify' && req.method === 'POST') {
        let body = {};
        try { body = await readBody(req, 16384); } catch { return json(res, 400, { ok: false, error: 'Invalid signed transaction payload.' }); }
        const challengeId = String(body.challengeId || '');
        const challenge = phantomSignChallenges.get(challengeId);
        if (!challenge) return json(res, 410, { ok: false, error: 'Signing challenge is missing, expired, or already used.' });
        phantomSignChallenges.delete(challengeId);
        if (Date.now() > challenge.expiresAt) return json(res, 410, { ok: false, error: 'Signing challenge expired. Start again.' });
        if (String(body.publicKey || '') !== challenge.publicKey) return json(res, 403, { ok: false, error: 'Connected wallet changed during signing.' });
        try {
          const verified = validatePhantomMemoTransaction(body.transactionBase64, challenge);
          return json(res, 200, {
            ok: true, verified: true, network: 'mainnet-beta', publicKey: challenge.publicKey,
            signature: verified.signature, messageBytes: verified.messageBytes,
            broadcast: false, feeCharged: false,
            detail: 'Phantom signature verified. The Memo transaction was not submitted to Solana.',
          });
        } catch (error) {
          return json(res, 422, { ok: false, verified: false, broadcast: false, error: String(error?.message || error).slice(0, 180) });
        }
      }

      if (p === '/api/wallet/balance' && req.method === 'GET') {
        const addr = bot.config.keypair ? bot.config.keypair.publicKey.toBase58() : bot.config.walletAddress;
        if (!addr) return json(res, 200, { sol: null, address: null, mode: 'none' });
        try {
          const conn = new Connection(bot.config.rpcUrl);
          const lamports = await conn.getBalance(addr);
          // Feed the bot's own cached balance: this is the explicit "check the
          // wallet" call, and the sizing panel must not keep showing a number
          // the operator has just disproved.
          bot.noteWalletSol(lamports / 1e9);
          return json(res, 200, { sol: lamports / 1e9, lamports, address: addr, mode: bot.config.keypair ? 'signer' : 'watch-only' });
        } catch (e) {
          return json(res, 502, { error: String(e.message || e).slice(0, 200), address: addr });
        }
      }

      if (p === '/api/balance' && req.method === 'GET') {
        // Read-only lookup of ANY address (e.g. the user's connected Phantom wallet).
        const addr = url.searchParams.get('address') || '';
        if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) return json(res, 400, { error: 'Invalid address' });
        try {
          const conn = new Connection(bot.config.rpcUrl);
          const lamports = await conn.getBalance(addr);
          return json(res, 200, { sol: lamports / 1e9, lamports, address: addr });
        } catch (e) {
          return json(res, 502, { error: String(e.message || e).slice(0, 200) });
        }
      }

      if (p === '/api/trade' && req.method === 'POST') {
        // Solana-only product transition: legacy execution is disabled until
        // atomic DEX-to-DEX Devnet validation and a separate release approval.
        return json(res, 423, {
          ok: false,
          liveOrderSent: false,
          error: 'Execution is locked. APEXCO currently supports read-only monitoring and paper simulation only.',
        });
      }

      // Protections: live knobs + lock state for the dashboard control panel.
      if (p === '/api/protections' && req.method === 'GET') {
        return json(res, 200, bot.protectionsView());
      }
      if (p === '/api/protections' && req.method === 'POST') {
        try {
          return json(res, 200, bot.setProtections(await readBody(req)));
        } catch (e) {
          return json(res, 400, { error: String(e.message || e).slice(0, 200) });
        }
      }
      if (p === '/api/protections/clear' && req.method === 'POST') {
        // Human override: drop all windowed-protection locks immediately.
        return json(res, 200, bot.clearProtectionLocks());
      }

      if (p.startsWith('/api/')) return json(res, 404, { error: 'Not found' });

      // Keep the redesigned APEXCO Terminal as the single dashboard entry.
      // Legacy bookmarks must not silently reopen the retired interface.
      if (p === '/classic' || p === '/index.html') {
        // Preserve the dashboard token query during the legacy-route redirect.
        res.writeHead(302, { Location: '/' });
        return res.end();
      }
      const file = p === '/' ? '/solana.html' : p;
      const abs = path.join(__dirname, 'public', path.normalize(file).replace(/^([.][.][/\\])+/, ''));
      if (!abs.startsWith(path.join(__dirname, 'public'))) return json(res, 403, { error: 'Forbidden' });
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] ?? 'application/octet-stream' });
        return res.end(fs.readFileSync(abs));
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    } catch (err) {
      return json(res, 500, { error: String(err.message || err).slice(0, 300) });
    }
  });

  server.listen(port, host, () => {
    const ips = host === '0.0.0.0'
      ? ['localhost', ...Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address)]
      : [host];
    console.log(`Dashboard: ${ips.map((h) => `http://${h}:${port}`).join('  |  ')}`);
    if (token) console.log('Remote devices: open the URL below and append ?k=<your DASH_TOKEN>');
    // Two-way Telegram: start the /buy /sell command receiver (if armed).
    if (bot.tgCommandsOn && bot.tgCommands.configured) {
      bot.tgCommands.start();
      console.log(`Telegram commands: ON — send /help to chat ${bot.tgCommands.chatId}`);
    } else if (bot.telegram.configured) {
      console.log('Telegram commands: off (set TELEGRAM_COMMANDS=1 in .env to arm /buy /sell)');
    }
  });
  server.on('close', () => unsub());
  return server;
}
