import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeDepth, evaluatePaperScalpLadder, fetchBinanceDepth, fetchMexcDepth, DEFAULT_SYMBOLS, publishPaperScalpResults } from '../src/cex-scalper-feed.js';

test('normalizes public depth into validated numeric levels', () => {
  const book = normalizeDepth({ asks: [['1.2', '30']], bids: [['1.1', '40']] }, { symbol: 'bonkusdt', atMs: 123, feeBps: 10 });
  assert.equal(book.venue, 'binance');
  assert.equal(book.symbol, 'BONKUSDT');
  assert.deepEqual(book.asks, [[1.2, 30]]);
  assert.deepEqual(book.bids, [[1.1, 40]]);
  assert.equal(book.atMs, 123);
});

test('rejects malformed public depth payloads', () => {
  assert.throws(() => normalizeDepth({ asks: [], bids: null }, { symbol: 'BONKUSDT' }), /invalid_public_depth_payload/);
});


test('evaluates the $20, $50 and $100 paper size ladder from the same confirmed books', () => {
  const entrySnapshots = [0, 1000, 2000].map((atMs) => ({
    venue: 'binance', symbol: 'BONKUSDT', atMs,
    asks: [[0.000002, 100000000]], bids: [[0.00000199, 100000000]], feeBps: 0,
  }));
  const exitSnapshot = {
    venue: 'binance', symbol: 'BONKUSDT', atMs: 7000,
    bids: [[0.00000202, 100000000]], feeBps: 0,
  };
  const results = evaluatePaperScalpLadder({
    entrySnapshots, exitSnapshot, nowMs: 7000,
    minConfirmations: 3, minConfirmSpanMs: 2000, maxConfirmSpanMs: 4000,
    maxHoldMs: 6000, maxEntryAgeMs: 5000, maxExitAgeMs: 2000,
    minBaseQty: 10, minNetUsd: 0, minNetBps: 0, slippageBufferBps: 0,
  });
  assert.deepEqual(results.map((result) => result.sizeUsd), [20, 50, 100]);
  assert.ok(results.every((result) => result.accepted && result.paperOnly && !result.liveOrderSent));
});


test('fetches Binance depth through its official market-data-only host', async () => {
  let requestedUrl;
  const book = await fetchBinanceDepth('PEPEUSDT', {
    feeBps: 10,
    fetchImpl: async (url, options) => {
      requestedUrl = String(url);
      assert.equal(options.headers.accept, 'application/json');
      assert.ok(options.signal);
      return {
        ok: true,
        json: async () => ({ asks: [['0.0000034', '1000000']], bids: [['0.0000033', '1000000']] }),
      };
    },
  });
  assert.match(requestedUrl, /^https:\/\/data-api\.binance\.vision\/api\/v3\/depth\?/);
  assert.match(requestedUrl, /symbol=PEPEUSDT/);
  assert.equal(book.venue, 'binance');
  assert.equal(book.feeBps, 10);
  assert.deepEqual(book.bids, [[0.0000033, 1000000]]);
});

test('fetches MEXC public spot depth without credentials and labels the venue', async () => {
  let requestedUrl;
  const book = await fetchMexcDepth('BONKUSDT', {
    feeBps: 10,
    fetchImpl: async (url, options) => {
      requestedUrl = String(url);
      assert.equal(options.headers.accept, 'application/json');
      assert.ok(options.signal);
      return {
        ok: true,
        json: async () => ({ asks: [['0.0000021', '1000000']], bids: [['0.0000020', '1000000']] }),
      };
    },
  });
  assert.match(requestedUrl, /^https:\/\/api\.mexc\.com\/api\/v3\/depth\?/);
  assert.match(requestedUrl, /symbol=BONKUSDT/);
  assert.equal(book.venue, 'mexc');
  assert.equal(book.feeBps, 10);
  assert.deepEqual(book.asks, [[0.0000021, 1000000]]);
});


test('paper scalp watchlist is limited to the three reviewed low-priced USDT markets', () => {
  assert.deepEqual(DEFAULT_SYMBOLS, ['BONKUSDT', 'PEPEUSDT', 'FLOKIUSDT']);
});


test('publishes only bounded paper result fields for the authenticated dashboard', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'apexco-scalp-'));
  const filePath = path.join(dir, 'results.json');
  try {
    await publishPaperScalpResults([{
      venue: 'mexc', symbol: 'BONKUSDT', sizeUsd: 20, netUsd: -0.12, netBps: -60,
      accepted: false, reasons: ['net_profit_below_usd_floor'], confirmations: 3,
      paperOnly: true, liveOrderSent: false, apiKey: 'must-not-be-persisted',
    }], { filePath, nowMs: 123456 });
    const saved = JSON.parse(await fs.readFile(filePath, 'utf8'));
    assert.equal(saved.generatedAt, new Date(123456).toISOString());
    assert.equal(saved.results.length, 1);
    assert.equal(saved.results[0].venue, 'mexc');
    assert.equal(saved.results[0].netUsd, -0.12);
    assert.equal(saved.results[0].paperOnly, true);
    assert.equal(saved.results[0].liveOrderSent, false);
    assert.equal(saved.results[0].apiKey, undefined);
    assert.deepEqual(saved.results[0].reasons, ['net_profit_below_usd_floor']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
