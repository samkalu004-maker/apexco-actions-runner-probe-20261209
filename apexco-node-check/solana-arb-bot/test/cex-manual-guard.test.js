import test from 'node:test';
import assert from 'node:assert/strict';
import { crossVenueAutoExecutionAllowed } from '../src/venue-exec.js';

test('wired cross-venue opportunities remain signal-only when manual mode is active', () => {
  assert.equal(crossVenueAutoExecutionAllowed({ wiredTradableCount: 1, autoTradeEnabled: false }), false);
});

test('cross-venue execution requires a wired candidate and explicit authorization', () => {
  assert.equal(crossVenueAutoExecutionAllowed({ wiredTradableCount: 0, autoTradeEnabled: true }), false);
  assert.equal(crossVenueAutoExecutionAllowed({ wiredTradableCount: 1, autoTradeEnabled: true }), true);
});
