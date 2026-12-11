import test from 'node:test';
import assert from 'node:assert/strict';
import { SizePlanner } from '../src/sizer.js';

test('size plan preserves both fresh leg quotes and pool evidence for every rung', async () => {
  const calls = [];
  const buyPools = [{ venue: 'raydium', poolId: 'buy-pool' }];
  const sellPools = [{ venue: 'orca', poolId: 'sell-pool' }];
  const scanner = {
    async quoteVenues(pair, buyKey, sellKey, { rawQuoteAmount }) {
      calls.push({ pair: pair.id, buyKey, sellKey, rawQuoteAmount });
      const input = BigInt(rawQuoteAmount);
      const bought = input - 1000n;
      return {
        buyVenue: buyKey,
        sellVenue: sellKey,
        legA: { inAmount: input.toString(), outAmount: bought.toString(), routePlan: [{ swapInfo: { ammKey: 'buy-pool' } }] },
        legB: { inAmount: bought.toString(), outAmount: (input + 1000n).toString(), routePlan: [{ swapInfo: { ammKey: 'sell-pool' } }] },
        buyPools,
        sellPools,
      };
    },
  };
  const planner = new SizePlanner({
    jupiter: {},
    config: { estPriorityFeeLamports: 0, jitoEnabled: false, executionBufferBps: 0 },
    scanner,
  });
  const plan = await planner.plan({
    pair: { id: 'USDC/USDT', base: 'USDC', quote: 'USDT' },
    buyKey: 'raydium',
    sellKey: 'orca',
    priceUsd: 1,
    floorBps: 0,
    minProfitUsd: 0,
    slippageBps: 50,
    bufferBps: 0,
    solPriceUsd: 100,
    ladder: [20, 50],
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(plan.rungs.map((r) => r.sizeUsd), [20, 50]);
  for (const rung of plan.rungs) {
    assert.ok(rung.legA?.inAmount);
    assert.ok(rung.legA?.outAmount);
    assert.ok(rung.legB?.inAmount);
    assert.ok(rung.legB?.outAmount);
    assert.deepEqual(rung.buyPools, buyPools);
    assert.deepEqual(rung.sellPools, sellPools);
    assert.equal(BigInt(rung.legA.outAmount), BigInt(rung.legB.inAmount));
  }
});
