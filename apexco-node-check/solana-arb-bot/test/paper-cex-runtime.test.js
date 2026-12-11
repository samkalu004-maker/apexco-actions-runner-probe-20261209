import test from 'node:test';
import assert from 'node:assert/strict';
import { runPaperScalpFromVenueStatuses } from '../src/paper-cex-runtime.js';

test('public multi-venue snapshots advance isolated paper scalp grids only', async () => {
  const gridStates = new Map();
  const statuses = ['binance', 'mexc'].map((id) => ({
    id, ok: true, feeBps: 10,
    rows: [{
      base: 'BTC', quote: 'USDT', venueSymbol: 'BTCUSDT',
      ask: 100, minQty: 0.001, minNotionalUsd: 5,
    }],
  }));
  const result = await runPaperScalpFromVenueStatuses(statuses, {
    gridStates,
    paperQuoteUsd: 50,
    orderUsd: 5,
    fetchDepth: async (venue, symbol) => ({
      venue, symbol,
      asks: [[99.5, 10]], bids: [[99.4, 10]],
      requestedAt: 1_000, receivedAt: 1_010, latencyMs: 10,
    }),
    now: () => 1_020,
  });
  assert.equal(result.pairsScanned, 1);
  assert.equal(result.paperEntryCount, 2);
  assert.equal(result.liveExecution, false);
  assert.equal(result.executable, false);
  assert.equal(gridStates.size, 2);
  assert.ok([...gridStates.values()].every((grid) => grid.some((level) => level.status === 'open')));
});

test('does not build grids from unsupported venues or unverified market rules', async () => {
  const result = await runPaperScalpFromVenueStatuses([
    { id: 'bybit', ok: true, feeBps: 10, rows: [{ base: 'BTC', quote: 'USDT', venueSymbol: 'BTCUSDT', ask: 100, minQty: 0.001, minNotionalUsd: 5 }] },
    { id: 'gate', ok: true, feeBps: 10, rows: [{ base: 'BTC', quote: 'USDT', venueSymbol: 'BTC_USDT', ask: 100, minQty: null, minNotionalUsd: 5 }] },
  ]);
  assert.equal(result.pairsScanned, 0);
  assert.equal(result.paperEntryCount, 0);
  assert.equal(result.liveExecution, false);
});
