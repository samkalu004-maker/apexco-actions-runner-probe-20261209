import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeGuardedPumpSwapRoundTripData } from '../src/solana-transaction-builder.js';

test('encodes the Anchor PumpSwap round-trip discriminator and seven u64 arguments', () => {
  const data = encodeGuardedPumpSwapRoundTripData({
    amountInLamports: 100n,
    minimumIntermediateOut: 200n,
    minimumReturn: 300n,
    minimumNetProfitLamports: 400n,
    networkFeeBudgetLamports: 500n,
    priorityFeeBudgetLamports: 600n,
    jitoTipBudgetLamports: 0n,
  });
  const expected = createHash('sha256').update('global:guarded_pumpswap_round_trip').digest().subarray(0, 8);
  assert.deepEqual(data.subarray(0, 8), expected);
  assert.equal(data.length, 64);
  const values = [];
  for (let offset = 8; offset < data.length; offset += 8) values.push(data.readBigUInt64LE(offset));
  assert.deepEqual(values, [100n, 200n, 300n, 400n, 500n, 600n, 0n]);
});

test('rejects zero swap amounts, overflow and malformed cost budgets', () => {
  const base = {
    amountInLamports: 1n, minimumIntermediateOut: 1n, minimumReturn: 1n,
    minimumNetProfitLamports: 1n, networkFeeBudgetLamports: 1n,
  };
  assert.throws(() => encodeGuardedPumpSwapRoundTripData({ ...base, amountInLamports: 0n }), /invalid_amount_in/);
  assert.throws(() => encodeGuardedPumpSwapRoundTripData({ ...base, minimumReturn: 1n << 64n }), /invalid_minimum_return/);
  assert.throws(() => encodeGuardedPumpSwapRoundTripData({ ...base, priorityFeeBudgetLamports: -1n }), /invalid_cost_budget/);
});
