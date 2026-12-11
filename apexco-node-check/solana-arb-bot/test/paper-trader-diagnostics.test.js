import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperTrader } from '../src/paper-trader.js';

test('paper skip stores the percentage and dollar threshold gaps', () => {
  const paper = new PaperTrader({ workerId: 'test', ledgerId: 'diagnostics-test' });
  const result = paper.runCycle([{
    pair: 'BONK/USDC',
    buyVenue: 'raydium',
    sellVenue: 'meteora',
    ageSec: 1,
    sizeUsd: 20,
    grossBps: 18,
    costBps: 12,
    netBps: 6,
    floorBps: 20,
    profitUsd: 0.012,
    minProfitUsd: 0.05,
    meetsThreshold: false,
    legA: { inAmount: '20000000', outAmount: '1000000' },
    legB: { inAmount: '1000000', outAmount: '20001200' },
  }]);
  assert.equal(result.accepted, false);
  const skip = paper.summary().recentSkips[0];
  assert.equal(skip.reason, 'scanner_threshold_not_met');
  assert.equal(skip.diagnostics.netBps, 6);
  assert.equal(skip.diagnostics.floorBps, 20);
  assert.equal(skip.diagnostics.floorGapBps, 14);
  assert.equal(skip.diagnostics.profitUsd, 0.012);
  assert.equal(skip.diagnostics.minProfitUsd, 0.05);
  assert.equal(skip.diagnostics.profitGapUsd, 0.038);
  assert.equal(skip.buyVenue, 'raydium');
  assert.equal(skip.sellVenue, 'meteora');
  assert.equal(paper.summary().tradesRecorded, 0);
});
