import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encodeGuardedRaydiumClmmRoundTripData } from '../src/raydium-clmm-transaction-builder.js';

const base = {
  amountInLamports: 100n,
  minimumIntermediateOut: 200n,
  minimumReturn: 300n,
  minimumNetProfitLamports: 400n,
  networkFeeBudgetLamports: 500n,
  priorityFeeBudgetLamports: 600n,
  jitoTipBudgetLamports: 700n,
  sqrtPriceLimitA: 0x0102030405060708090a0b0c0d0e0f10n,
  sqrtPriceLimitB: 0x1112131415161718191a1b1c1d1e1f20n,
  firstLegRemainingCount: 3,
};

test('encodes exact Anchor Raydium CLMM round-trip arguments and fixed 97-byte layout', () => {
  const data = encodeGuardedRaydiumClmmRoundTripData(base);
  const expected = createHash('sha256').update('global:guarded_raydium_clmm_round_trip').digest().subarray(0, 8);
  assert.deepEqual(data.subarray(0, 8), expected);
  assert.equal(data.length, 97);
  assert.deepEqual([
    data.readBigUInt64LE(8), data.readBigUInt64LE(16), data.readBigUInt64LE(24),
  ], [100n, 200n, 300n]);
  assert.equal(data.readBigUInt64LE(32), base.sqrtPriceLimitA & ((1n << 64n) - 1n));
  assert.equal(data.readBigUInt64LE(40), base.sqrtPriceLimitA >> 64n);
  assert.equal(data.readBigUInt64LE(48), base.sqrtPriceLimitB & ((1n << 64n) - 1n));
  assert.equal(data.readBigUInt64LE(56), base.sqrtPriceLimitB >> 64n);
  assert.equal(data[64], 3);
  assert.deepEqual([
    data.readBigUInt64LE(65), data.readBigUInt64LE(73),
    data.readBigUInt64LE(81), data.readBigUInt64LE(89),
  ], [400n, 500n, 600n, 700n]);
});

test('allows one tick array without a bitmap and eight remaining accounts with bitmap', () => {
  assert.equal(encodeGuardedRaydiumClmmRoundTripData({ ...base, firstLegRemainingCount: 1 }).length, 97);
  assert.equal(encodeGuardedRaydiumClmmRoundTripData({ ...base, firstLegRemainingCount: 8 }).length, 97);
});

test('rejects invalid amount, cost budgets, price limits and account group boundary', () => {
  assert.throws(() => encodeGuardedRaydiumClmmRoundTripData({ ...base, amountInLamports: 0n }), /invalid_amount_in/);
  assert.throws(() => encodeGuardedRaydiumClmmRoundTripData({ ...base, networkFeeBudgetLamports: -1n }), /invalid_network_fee_budget/);
  assert.throws(() => encodeGuardedRaydiumClmmRoundTripData({ ...base, sqrtPriceLimitA: 1n << 128n }), /invalid_sqrt_price_limit/);
  assert.throws(() => encodeGuardedRaydiumClmmRoundTripData({ ...base, firstLegRemainingCount: 0 }), /invalid_first_leg_remaining_count/);
  assert.throws(() => encodeGuardedRaydiumClmmRoundTripData({ ...base, firstLegRemainingCount: 9 }), /invalid_first_leg_remaining_count/);
});
