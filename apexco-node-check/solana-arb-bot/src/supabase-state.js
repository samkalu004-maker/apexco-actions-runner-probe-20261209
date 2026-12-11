import fs from 'node:fs';
import path from 'node:path';

const TABLE = 'apexco_state';
const pending = new Map();
let flushing = false;
let retryTimer = null;
let retryDelayMs = 5000;
let warnedMissing = false;

function credentials() {
  if (process.env.ISOLATED_INSTANCE === '1') return null;
  const url = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return url && key ? { url, key } : null;
}

function headers(key, extra = {}) {
  return {
    apikey: key,
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    'Accept-Profile': 'public',
    'Content-Profile': 'public',
    ...extra,
  };
}

async function requestState(stateKey) {
  const auth = credentials();
  if (!auth) return null;
  const url = auth.url + '/rest/v1/' + TABLE
    + '?state_key=eq.' + encodeURIComponent(stateKey)
    + '&select=payload,updated_at';
  const response = await fetch(url, { headers: headers(auth.key) });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 240);
    throw new Error('Supabase state read failed (' + response.status + '): ' + detail);
  }
  const rows = await response.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

/**
 * Restore the last committed server-side state before the ledger constructors
 * run. A missing row is a normal first boot; a read failure leaves the local
 * copy untouched and is surfaced in logs.
 */
export async function restoreSupabaseState(stateKey, filePath) {
  const auth = credentials();
  if (!auth) {
    if (!warnedMissing) {
      warnedMissing = true;
      const missing = [];
      if (!String(process.env.SUPABASE_URL || '').trim()) missing.push('SUPABASE_URL');
      if (!String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) missing.push('SUPABASE_SERVICE_ROLE_KEY');
      console.warn('[supabase] persistence disabled; missing Render environment variable(s): ' + missing.join(', '));
    }
    return false;
  }
  try {
    const row = await requestState(stateKey);
    if (!row || !row.payload || typeof row.payload !== 'object') {
      console.info('[supabase] no saved ' + stateKey + ' state yet');
      return false;
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = filePath + '.supabase.tmp';
    fs.writeFileSync(tmp, JSON.stringify(row.payload));
    fs.renameSync(tmp, filePath);
    console.info('[supabase] restored ' + stateKey + ' state from ' + TABLE + ' (' + (row.updated_at || 'timestamp unavailable') + ')');
    return true;
  } catch (error) {
    console.error('[supabase] could not restore ' + stateKey + ' state; preserving local ledger:', String(error?.message || error).slice(0, 240));
    return false;
  }
}

/**
 * Queue a snapshot after the local atomic write. Per-key writes are serialized;
 * if several saves occur while a request is in flight, only the newest
 * snapshot is sent next. No request is awaited from a synchronous ledger save.
 */
export function queueSupabaseState(stateKey, payload) {
  if (!credentials()) return;
  try {
    pending.set(stateKey, JSON.parse(JSON.stringify(payload)));
    if (!flushing) void flushPending();
  } catch (error) {
    console.error('[supabase] could not queue ' + stateKey + ' state:', String(error?.message || error).slice(0, 200));
  }
}

async function flushPending() {
  if (flushing) return;
  flushing = true;
  let failed = false;
  let activeWrite = null;
  try {
    while (pending.size) {
      const [stateKey, payload] = pending.entries().next().value;
      pending.delete(stateKey);
      activeWrite = { stateKey, payload };
      const auth = credentials();
      if (!auth) { pending.set(stateKey, payload); activeWrite = null; break; }
      const response = await fetch(auth.url + '/rest/v1/' + TABLE + '?on_conflict=state_key', {
        method: 'POST',
        headers: headers(auth.key, { Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify([{ state_key: stateKey, payload, updated_at: new Date().toISOString() }]),
      });
      if (!response.ok) {
        failed = true;
        const detail = (await response.text()).slice(0, 240);
        // Retain the failed snapshot for the next save/restart instead of
        // silently dropping the ledger update.
        if (!pending.has(stateKey)) pending.set(stateKey, payload);
        console.error('[supabase] ' + stateKey + ' state write failed (' + response.status + '): ' + detail);
        break;
      }
      activeWrite = null;
      retryDelayMs = 5000;
      console.info('[supabase] persisted ' + stateKey + ' state');
    }
  } catch (error) {
    failed = true;
    if (activeWrite && !pending.has(activeWrite.stateKey)) pending.set(activeWrite.stateKey, activeWrite.payload);
    console.error('[supabase] state write error:', String(error?.message || error).slice(0, 240));
  } finally {
    flushing = false;
    if (pending.size && !failed) void flushPending();
    else if (pending.size && failed && !retryTimer) {
      const delay = retryDelayMs;
      retryDelayMs = Math.min(retryDelayMs * 2, 60000);
      retryTimer = setTimeout(() => { retryTimer = null; void flushPending(); }, delay);
    }
  }
}
