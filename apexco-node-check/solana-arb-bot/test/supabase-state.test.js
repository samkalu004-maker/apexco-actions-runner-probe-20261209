import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('restores the server-side ledger snapshot before startup', async () => {
  const priorUrl = process.env.SUPABASE_URL;
  const priorKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const priorIsolated = process.env.ISOLATED_INSTANCE;
  const priorFetch = global.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apexco-state-'));
  const file = path.join(dir, 'memory.json');
  const payload = { ledger: [{ pair: 'SOL/USDC', netBps: 18 }], pairMeta: {}, venueMeta: {}, meta: {} };
  try {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-secret';
    delete process.env.ISOLATED_INSTANCE;
    global.fetch = async (url, options) => {
      assert.match(String(url), /apexco_state\?state_key=eq\.memory/);
      assert.equal(options.headers.apikey, 'test-only-secret');
      return { ok: true, status: 200, json: async () => [{ payload, updated_at: '2026-11-12T00:00:00Z' }] };
    };
    const { restoreSupabaseState } = await import('../src/supabase-state.js?restore-test');
    assert.equal(await restoreSupabaseState('memory', file), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), payload);
  } finally {
    global.fetch = priorFetch;
    if (priorUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = priorUrl;
    if (priorKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = priorKey;
    if (priorIsolated === undefined) delete process.env.ISOLATED_INSTANCE; else process.env.ISOLATED_INSTANCE = priorIsolated;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isolated instances do not restore shared pool state', async () => {
  const priorUrl = process.env.SUPABASE_URL;
  const priorKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const priorIsolated = process.env.ISOLATED_INSTANCE;
  const priorFetch = global.fetch;
  try {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-secret';
    process.env.ISOLATED_INSTANCE = '1';
    global.fetch = async () => { throw new Error('must not call shared database'); };
    const { restoreSupabaseState } = await import('../src/supabase-state.js?isolated-test');
    assert.equal(await restoreSupabaseState('pool', path.join(os.tmpdir(), 'unused-pool.json')), false);
  } finally {
    global.fetch = priorFetch;
    if (priorUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = priorUrl;
    if (priorKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = priorKey;
    if (priorIsolated === undefined) delete process.env.ISOLATED_INSTANCE; else process.env.ISOLATED_INSTANCE = priorIsolated;
  }
});
