import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePaperScalp } from '../src/cex-scalper.js';

const entrySnapshots = [
  { venue: 'binance', symbol: 'BONKUSDT', atMs: 1_000, feeBps: 10, asks: [[1, 100]], bids: [[0.99, 100]] },
  { venue: 'binance', symbol: 'BONKUSDT', atMs: 2_000, feeBps: 10, asks: [[1, 100]], bids: [[0.99, 100]] },
  { venue: 'binance', symbol: 'BONKUSDT', atMs: 3_100, feeBps: 10, asks: [[1, 100]], bids: [[0.99, 100]] },
];
const exitSnapshot = { venue: 'binance', symbol: 'BONKUSDT', atMs: 3_500, feeBps: 10, bids: [[1.02, 100]] };

test('accepts a fully covered positive paper scalp after three confirmations', () => {
  const result = evaluatePaperScalp({ entrySnapshots, exitSnapshot, sizeUsd: 20, nowMs: 4_000, minBaseQty: 10 });
  assert.equal(result.accepted, true);
  assert.equal(result.paperOnly, true);
  assert.equal(result.liveOrderSent, false);
  assert.ok(result.netUsd > 0);
  assert.ok(result.buyFeeUsd > 0);
  assert.ok(result.sellFeeUsd > 0);
});

test('rejects shallow entry and exit books', () => {
  const shallowEntry = entrySnapshots.map((s) => ({ ...s, asks: [[1, 2]] }));
  assert.equal(evaluatePaperScalp({ entrySnapshots: shallowEntry, exitSnapshot, nowMs: 4_000 }).reasons[0], 'insufficient_entry_depth');
  const shallowExit = { ...exitSnapshot, bids: [[1.02, 2]] };
  assert.equal(evaluatePaperScalp({ entrySnapshots, exitSnapshot: shallowExit, nowMs: 4_000 }).reasons[0], 'insufficient_exit_depth');
});

test('rejects stale books and confirmation windows outside the 2–4 second burst', () => {
  assert.equal(evaluatePaperScalp({ entrySnapshots, exitSnapshot, nowMs: 20_000 }).reasons[0], 'stale_entry_book');
  const close = entrySnapshots.map((s, i) => ({ ...s, atMs: 1_000 + i * 100 }));
  assert.equal(evaluatePaperScalp({ entrySnapshots: close, exitSnapshot, nowMs: 4_000 }).reasons[0], 'confirmation_window_too_short');
  const spreadOut = entrySnapshots.map((s, i) => ({ ...s, atMs: 1_000 + i * 2_500 }));
  const laterExit = { ...exitSnapshot, atMs: 6_200 };
  assert.equal(evaluatePaperScalp({ entrySnapshots: spreadOut, exitSnapshot: laterExit, nowMs: 6_500 }).reasons[0], 'confirmation_window_too_long');
});

test('rejects mismatched venues, symbols, fees and fewer than ten whole units', () => {
  assert.equal(evaluatePaperScalp({ entrySnapshots, exitSnapshot: { ...exitSnapshot, venue: 'mexc' }, nowMs: 4_000 }).reasons[0], 'exit_identity_mismatch');
  const badFees = entrySnapshots.map((s) => ({ ...s, feeBps: -1 }));
  assert.equal(evaluatePaperScalp({ entrySnapshots: badFees, exitSnapshot, nowMs: 4_000 }).reasons[0], 'invalid_fee_schedule');
  assert.equal(evaluatePaperScalp({ entrySnapshots, exitSnapshot, nowMs: 4_000, minBaseQty: 10_000 }).reasons[0], 'below_minimum_whole_token_quantity');
});

test('does not call an edge profitable after fees and slippage reserve', () => {
  const flatExit = { ...exitSnapshot, bids: [[1, 100]] };
  const result = evaluatePaperScalp({ entrySnapshots, exitSnapshot: flatExit, nowMs: 4_000 });
  assert.equal(result.accepted, false);
  assert.ok(result.reasons.includes('net_profit_below_usd_floor'));
});


test('does not treat a valid entry book as stale merely because the simulated hold elapsed', () => {
  const entries = [0, 1000, 2000].map((atMs) => ({ venue: 'binance', symbol: 'BONKUSDT', atMs, asks: [[0.00002, 2000000]], bids: [[0.000019, 2000000]], feeBps: 0 }));
  const exitSnapshot = { venue: 'binance', symbol: 'BONKUSDT', atMs: 7000, bids: [[0.000021, 2000000]], feeBps: 0 };
  const result = evaluatePaperScalp({ entrySnapshots: entries, exitSnapshot, sizeUsd: 20, nowMs: 7000, entryDecisionAtMs: 2000, maxHoldMs: 6000, minNetUsd: 0, minNetBps: 0, slippageBufferBps: 0 });
  assert.equal(result.accepted, true);
  assert.equal(result.reasons.length, 0);
});
