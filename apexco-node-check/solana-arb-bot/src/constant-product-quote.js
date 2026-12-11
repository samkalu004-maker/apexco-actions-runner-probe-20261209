const BPS = 10_000n;

function positiveRaw(value, name) {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !Number.isSafeInteger(value)) {
    throw new TypeError(name + ' must be an integer raw-unit amount');
  }
  const parsed = BigInt(value);
  if (parsed <= 0n) throw new RangeError(name + ' must be greater than zero');
  return parsed;
}

function feeRate(value) {
  if (!Number.isInteger(value) || value < 0 || value >= 10_000) {
    throw new RangeError('feeBps must be an integer from 0 to 9999');
  }
  return BigInt(value);
}

/**
 * Exact-in constant-product quote using integer arithmetic only.
 * This helper does not discover pools, validate PDA authorities, or certify
 * any venue's fee schedule. Callers must supply verified reserves and fees.
 */
export function quoteConstantProductExactIn({
  amountInRaw, reserveInRaw, reserveOutRaw, feeBps,
}) {
  const amountIn = positiveRaw(amountInRaw, 'amountInRaw');
  const reserveIn = positiveRaw(reserveInRaw, 'reserveInRaw');
  const reserveOut = positiveRaw(reserveOutRaw, 'reserveOutRaw');
  const fee = feeRate(feeBps);
  // Round fees up so quotes never overstate output when the venue charges
  // a fractional raw-unit fee. This is conservative; venue-specific math
  // must still be verified before using this helper for execution.
  const feeRaw = (amountIn * fee + BPS - 1n) / BPS;
  const amountAfterFee = amountIn - feeRaw;
  const amountOut = (reserveOut * amountAfterFee) / (reserveIn + amountAfterFee);
  if (amountOut <= 0n || amountOut >= reserveOut) throw new RangeError('quote_output_out_of_range');
  const spotOut = (reserveOut * amountIn) / reserveIn;
  const priceImpactBps = spotOut > 0n
    ? Number(((spotOut - amountOut) * BPS) / spotOut)
    : null;
  return Object.freeze({
    amountInRaw: amountIn.toString(),
    feeRaw: feeRaw.toString(),
    amountAfterFeeRaw: amountAfterFee.toString(),
    amountOutRaw: amountOut.toString(),
    priceImpactBps,
    feeBps: Number(fee),
    math: 'constant_product_exact_in_integer',
    executable: false,
  });
}

/**
 * Quotes a two-pool round trip only when both pools are explicitly identified
 * as constant-product and their mint path closes. No net-profit or executable
 * claim is made: vault authorities, venue fees, network costs and transaction
 * simulation must be independently verified by later pipeline stages.
 */
export function quoteConstantProductRoundTrip({
  amountInRaw, mintIn, mintIntermediate, mintOut, legA, legB,
}) {
  if (!mintIn || !mintIntermediate || mintOut !== mintIn || mintIntermediate === mintIn) {
    throw new Error('invalid_round_trip_mint_path');
  }
  if (!legA || !legB || legA.curve !== 'constant_product' || legB.curve !== 'constant_product') {
    throw new Error('unsupported_quote_curve');
  }
  if (!legA.poolAddress || !legA.programId || !legB.poolAddress || !legB.programId
    || legA.poolAddress === legB.poolAddress) {
    throw new Error('incomplete_or_reused_pool_identity');
  }
  if (legA.mintIn !== mintIn || legA.mintOut !== mintIntermediate
    || legB.mintIn !== mintIntermediate || legB.mintOut !== mintOut) {
    throw new Error('pool_mint_path_mismatch');
  }
  const first = quoteConstantProductExactIn({
    amountInRaw,
    reserveInRaw: legA.reserveInRaw,
    reserveOutRaw: legA.reserveOutRaw,
    feeBps: legA.feeBps,
  });
  const second = quoteConstantProductExactIn({
    amountInRaw: first.amountOutRaw,
    reserveInRaw: legB.reserveInRaw,
    reserveOutRaw: legB.reserveOutRaw,
    feeBps: legB.feeBps,
  });
  const grossProfitRaw = BigInt(second.amountOutRaw) - BigInt(amountInRaw);
  return Object.freeze({
    chain: 'solana',
    network: 'devnet',
    mintIn,
    mintIntermediate,
    mintOut,
    amountInRaw: String(amountInRaw),
    intermediateAmountRaw: first.amountOutRaw,
    amountOutRaw: second.amountOutRaw,
    grossProfitRaw: grossProfitRaw.toString(),
    netProfitRaw: null,
    netProfitVerified: false,
    legA: first,
    legB: second,
    executable: false,
    atomicRoute: false,
    reason: 'quote_only_authority_fees_network_costs_and_atomic_simulation_unverified',
  });
}
