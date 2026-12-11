import test from 'node:test';
import assert from 'node:assert/strict';
import {
  quoteConstantProductExactIn,
  quoteConstantProductRoundTrip,
} from '../src/constant-product-quote.js';

test('constant-product exact-in quote uses integer fee and reserve arithmetic', () => {
  const quote = quoteConstantProductExactIn({
    amountInRaw: '1000', reserveInRaw: '100000', reserveOutRaw: '200000', feeBps: 30,
  });
  assert.equal(quote.feeRaw, '3');
  assert.equal(quote.amountAfterFeeRaw, '997');
  assert.equal(quote.amountOutRaw, '1974');
  assert.equal(quote.executable, false);
});

test('fractional raw-unit fees round up conservatively', () => {
  assert.throws(() => quoteConstantProductExactIn({
    amountInRaw: '1', reserveInRaw: '100000', reserveOutRaw: '200000', feeBps: 1,
  }), /quote_output_out_of_range/);
});

test('exact-in quote rejects unsafe numbers, invalid reserves and invalid fee rates', () => {
  assert.throws(() => quoteConstantProductExactIn({
    amountInRaw: Number.MAX_SAFE_INTEGER + 1, reserveInRaw: '100', reserveOutRaw: '100', feeBps: 30,
  }), /integer raw-unit/);
  assert.throws(() => quoteConstantProductExactIn({
    amountInRaw: '1', reserveInRaw: '0', reserveOutRaw: '100', feeBps: 30,
  }), /greater than zero/);
  assert.throws(() => quoteConstantProductExactIn({
    amountInRaw: '1', reserveInRaw: '100', reserveOutRaw: '100', feeBps: 10000,
  }), /feeBps/);
});

const pool = (poolAddress, mintIn, mintOut, reserveInRaw, reserveOutRaw) => ({
  curve: 'constant_product',
  poolAddress,
  programId: '11111111111111111111111111111111',
  mintIn,
  mintOut,
  reserveInRaw,
  reserveOutRaw,
  feeBps: 30,
});

test('round-trip quote requires a closed mint path and two distinct identified pools', () => {
  const legA = pool('pool-a', 'mint-x', 'mint-y', '100000', '200000');
  const legB = pool('pool-b', 'mint-y', 'mint-x', '200000', '105000');
  const quote = quoteConstantProductRoundTrip({
    amountInRaw: '1000', mintIn: 'mint-x', mintIntermediate: 'mint-y', mintOut: 'mint-x', legA, legB,
  });
  assert.equal(quote.network, 'devnet');
  assert.equal(quote.netProfitVerified, false);
  assert.equal(quote.netProfitRaw, null);
  assert.equal(quote.executable, false);
  assert.equal(quote.atomicRoute, false);
  assert.ok(BigInt(quote.amountOutRaw) > 0n);
  assert.throws(() => quoteConstantProductRoundTrip({
    amountInRaw: '1000', mintIn: 'mint-x', mintIntermediate: 'mint-y', mintOut: 'mint-z', legA, legB,
  }), /invalid_round_trip_mint_path/);
  assert.throws(() => quoteConstantProductRoundTrip({
    amountInRaw: '1000', mintIn: 'mint-x', mintIntermediate: 'mint-y', mintOut: 'mint-x',
    legA, legB: { ...legB, poolAddress: legA.poolAddress },
  }), /incomplete_or_reused_pool_identity/);
  assert.throws(() => quoteConstantProductRoundTrip({
    amountInRaw: '1000', mintIn: 'mint-x', mintIntermediate: 'mint-y', mintOut: 'mint-x',
    legA, legB: { ...legB, curve: 'whirlpool' },
  }), /unsupported_quote_curve/);
});

test('round-trip quote rejects leg mint mismatch', () => {
  const legA = pool('pool-a', 'mint-x', 'mint-y', '100000', '200000');
  const legB = pool('pool-b', 'mint-z', 'mint-x', '200000', '105000');
  assert.throws(() => quoteConstantProductRoundTrip({
    amountInRaw: '1000', mintIn: 'mint-x', mintIntermediate: 'mint-y', mintOut: 'mint-x', legA, legB,
  }), /pool_mint_path_mismatch/);
});
