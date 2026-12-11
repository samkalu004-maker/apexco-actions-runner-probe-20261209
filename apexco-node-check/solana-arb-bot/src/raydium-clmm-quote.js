import { decode as decodeBase58 } from './bs58.js';
import { findProgramAddress } from './solana-pda.js';

export const RAYDIUM_CLMM_QUOTE_CONSTANTS = Object.freeze({
  programId: 'DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH',
  tickArrayDiscriminator: [192, 155, 85, 205, 49, 249, 129, 42],
  tickArrayAccountSize: 10_240,
  tickArrayHeaderSize: 44,
  tickArrayCount: 60,
  tickStateSize: 168,
  tickStateLiquidityNetOffset: 4,
  tickStateLiquidityGrossOffset: 20,
  tickStateOrdersAmountOffset: 124,
  tickStatePartFilledOrdersOffset: 132,
  tickArrayInitializedCountOffset: 10_124,
  feeDenominator: 1_000_000n,
  minTick: -443636,
  maxTick: 443636,
  minSqrtPriceX64: 4_295_048_016n,
  maxSqrtPriceX64: 79_226_673_521_066_979_257_578_248_091n,
  q64: 1n << 64n,
});

const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const TICK_FACTORS = [
  0xfffcb933bd6fb800n, 0xfff97272373d4000n, 0xfff2e50f5f657000n,
  0xffe5caca7e10f000n, 0xffcb9843d60f7000n, 0xff973b41fa98e800n,
  0xff2ea16466c9b000n, 0xfe5dee046a9a3800n, 0xfcbe86c7900bb000n,
  0xf987a7253ac65800n, 0xf3392b0822bb6000n, 0xe7159475a2caf000n,
  0xd097f3bdfd2f2000n, 0xa9f746462d9f8000n, 0x70d869a156f31c00n,
  0x31be135f97ed3200n, 0x09aa508b5b85a500n, 0x005d6af8dedc582cn,
  0x00002216e584f5fan,
];

function ceilDiv(numerator, denominator) {
  if (denominator <= 0n || numerator < 0n) throw new Error('raydium_clmm_invalid_division');
  return numerator === 0n ? 0n : (numerator - 1n) / denominator + 1n;
}
function readU128(data, offset) {
  return data.readBigUInt64LE(offset) | (data.readBigUInt64LE(offset + 8) << 64n);
}
function readI128(data, offset) {
  const value = readU128(data, offset);
  return value >= (1n << 127n) ? value - (1n << 128n) : value;
}
function accountBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return Buffer.from(value[0], value[1] || 'base64');
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  if (value?.data) return accountBuffer(value.data);
  throw new Error('raydium_clmm_tick_array_data_missing');
}
function arrayStartIndex(tick, spacing) {
  const span = 60 * spacing;
  return Math.floor(tick / span) * span;
}
export function deriveRaydiumClmmTickArrayAddress(poolAddress, startTickIndex) {
  const start = Buffer.alloc(4);
  start.writeInt32BE(startTickIndex);
  return findProgramAddress(
    [Buffer.from('tick_array'), decodeBase58(poolAddress), start],
    RAYDIUM_CLMM_QUOTE_CONSTANTS.programId,
  ).address;
}

export function raydiumClmmSqrtPriceAtTick(tick) {
  const c = RAYDIUM_CLMM_QUOTE_CONSTANTS;
  if (!Number.isInteger(tick) || tick < c.minTick || tick > c.maxTick) {
    throw new Error('raydium_clmm_tick_out_of_range');
  }
  const absTick = Math.abs(tick);
  let ratio = (absTick & 1) !== 0 ? TICK_FACTORS[0] : c.q64;
  for (let bit = 1; bit < TICK_FACTORS.length; bit += 1) {
    if ((absTick & (1 << bit)) !== 0) ratio = (ratio * TICK_FACTORS[bit]) >> 64n;
  }
  if (tick > 0) ratio = U128_MAX / ratio;
  return ratio;
}

function deltaAmounts(sqrtA, sqrtB, liquidity, zeroForOne, { overflowAsNull = false } = {}) {
  const lower = sqrtA < sqrtB ? sqrtA : sqrtB;
  const upper = sqrtA < sqrtB ? sqrtB : sqrtA;
  if (lower <= 0n || liquidity <= 0n) throw new Error('raydium_clmm_invalid_swap_delta');
  const diff = upper - lower;
  const amount1X64 = liquidity * diff;
  const product = lower * upper;
  const amounts = zeroForOne
    ? {
      amountIn: ceilDiv(amount1X64 << 64n, product),
      amountOut: amount1X64 >> 64n,
    }
    : {
      amountIn: ceilDiv(amount1X64, RAYDIUM_CLMM_QUOTE_CONSTANTS.q64),
      amountOut: (amount1X64 << 64n) / product,
    };
  // Raydium treats a target-range MaxTokenOverflow as "target unreachable"
  // and computes a smaller partial step. Partial-step overflows still fail.
  if (amounts.amountIn > U64_MAX || amounts.amountOut > U64_MAX) {
    if (overflowAsNull) return null;
    throw new Error('raydium_clmm_swap_delta_overflow');
  }
  return amounts;
}

function nextSqrtPriceFromInput(sqrtPrice, liquidity, amountIn, zeroForOne) {
  const q64 = RAYDIUM_CLMM_QUOTE_CONSTANTS.q64;
  if (zeroForOne) {
    const numerator = liquidity * q64 * sqrtPrice;
    const denominator = liquidity * q64 + amountIn * sqrtPrice;
    return ceilDiv(numerator, denominator);
  }
  return sqrtPrice + (amountIn * q64) / liquidity;
}


function tickArrayBitmapValue(words) {
  if (!Array.isArray(words) || words.length !== 16) {
    throw new Error('raydium_clmm_tick_array_bitmap_missing');
  }
  return words.reduce((value, word, index) => {
    const limb = BigInt(word);
    if (limb < 0n || limb > U64_MAX) throw new Error('raydium_clmm_tick_array_bitmap_invalid');
    return value | (limb << (64n * BigInt(index)));
  }, 0n);
}
function bitmapBitPosition(startTickIndex, spacing) {
  const span = RAYDIUM_CLMM_QUOTE_CONSTANTS.tickArrayCount * spacing;
  if (startTickIndex % span !== 0) throw new Error('raydium_clmm_tick_array_start_invalid');
  const compressed = Math.trunc(startTickIndex / span) + 512;
  const bitPosition = Math.abs(compressed);
  if (bitPosition >= 1024) throw new Error('raydium_clmm_bitmap_extension_unsupported');
  return bitPosition;
}
function bitmapHasArray(bitmap, startTickIndex, spacing) {
  const bit = bitmapBitPosition(startTickIndex, spacing);
  return ((bitmap >> BigInt(bit)) & 1n) === 1n;
}
export function nextRaydiumClmmInitializedTickArrayStartIndex(bitmapWords, lastStartTickIndex, spacing, zeroForOne) {
  const bitmap = typeof bitmapWords === 'bigint' ? bitmapWords : tickArrayBitmapValue(bitmapWords);
  const span = RAYDIUM_CLMM_QUOTE_CONSTANTS.tickArrayCount * spacing;
  const boundary = span * 512;
  const nextStart = lastStartTickIndex + (zeroForOne ? -span : span);
  if (nextStart < -boundary || nextStart >= boundary) {
    return { found: false, startTickIndex: lastStartTickIndex };
  }
  const bitPosition = bitmapBitPosition(nextStart, spacing);
  let nextBit;
  if (zeroForOne) {
    const lowerBits = bitmap & ((1n << BigInt(bitPosition + 1)) - 1n);
    if (lowerBits === 0n) return { found: false, startTickIndex: lastStartTickIndex };
    nextBit = lowerBits.toString(2).length - 1;
  } else {
    const shifted = bitmap >> BigInt(bitPosition);
    if (shifted === 0n) return { found: false, startTickIndex: lastStartTickIndex };
    const leastBit = shifted & -shifted;
    nextBit = bitPosition + leastBit.toString(2).length - 1;
  }
  return { found: true, startTickIndex: (nextBit - 512) * span };
}

function parseTickArray(account, pool, spacing) {
  const c = RAYDIUM_CLMM_QUOTE_CONSTANTS;
  if (!account || account.owner !== c.programId) throw new Error('raydium_clmm_tick_array_owner_mismatch');
  const data = accountBuffer(account);
  if (data.length !== c.tickArrayAccountSize) throw new Error('raydium_clmm_tick_array_size_mismatch');
  if (!data.subarray(0, 8).equals(Buffer.from(c.tickArrayDiscriminator))) {
    throw new Error('raydium_clmm_tick_array_discriminator_mismatch');
  }
  const poolId = data.subarray(8, 40);
  if (!poolId.equals(Buffer.from(decodeBase58(pool.poolAddress)))) {
    throw new Error('raydium_clmm_tick_array_pool_mismatch');
  }
  const startTickIndex = data.readInt32LE(40);
  if (startTickIndex % (c.tickArrayCount * spacing) !== 0) {
    throw new Error('raydium_clmm_tick_array_start_invalid');
  }
  if (typeof account.address !== 'string' || deriveRaydiumClmmTickArrayAddress(pool.poolAddress, startTickIndex) !== account.address) {
    throw new Error('raydium_clmm_tick_array_pda_mismatch');
  }
  const ticks = [];
  let initializedCount = 0;
  for (let index = 0; index < c.tickArrayCount; index += 1) {
    const offset = c.tickArrayHeaderSize + index * c.tickStateSize;
    const liquidityNet = readI128(data, offset + c.tickStateLiquidityNetOffset);
    const liquidityGross = readU128(data, offset + c.tickStateLiquidityGrossOffset);
    const ordersAmount = data.readBigUInt64LE(offset + c.tickStateOrdersAmountOffset);
    const partFilledOrders = data.readBigUInt64LE(offset + c.tickStatePartFilledOrdersOffset);
    if (ordersAmount !== 0n || partFilledOrders !== 0n) {
      throw new Error('raydium_clmm_limit_orders_unsupported');
    }
    if (liquidityGross > 0n) {
      const tick = data.readInt32LE(offset);
      const expectedTick = startTickIndex + index * spacing;
      if (tick !== expectedTick || tick < c.minTick || tick > c.maxTick) {
        throw new Error('raydium_clmm_tick_index_mismatch');
      }
      if (liquidityNet > liquidityGross || liquidityNet < -liquidityGross) {
        throw new Error('raydium_clmm_tick_liquidity_net_invalid');
      }
      ticks.push({ tick, liquidityNet });
      initializedCount += 1;
    }
  }
  if (data[c.tickArrayInitializedCountOffset] !== initializedCount) {
    throw new Error('raydium_clmm_tick_array_initialized_count_mismatch');
  }
  return { address: account.address || null, startTickIndex, ticks };
}

export function quoteRaydiumClmmExactIn({
  pool, ammConfig, amountIn, inputMint, tickArrays,
  sqrtPriceLimitX64 = null, maxSteps = 512,
}) {
  const c = RAYDIUM_CLMM_QUOTE_CONSTANTS;
  if (!pool || pool.protocol !== 'raydiumClmm' || pool.network !== 'devnet') {
    throw new Error('raydium_clmm_devnet_pool_required');
  }
  if (pool.basePoolStateValid !== true || pool.raydiumClmmConfigValidated !== true
    || pool.vaultsValidated !== true || pool.mintsValidated !== true) {
    throw new Error('raydium_clmm_pool_state_not_validated');
  }
  if (!pool.swapEnabled || pool.seedIndex !== 0 || pool.feeModeValid !== true || pool.feeOn !== 0) {
    throw new Error('raydium_clmm_unsupported_pool_mode');
  }
  if (pool.dynamicFeeEnabled === true || pool.dynamicFeeParamsValid !== true) {
    throw new Error('raydium_clmm_dynamic_fee_quote_unsupported');
  }
  if (pool.tokenProgramA !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
    || pool.tokenProgramB !== 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') {
    throw new Error('raydium_clmm_classic_spl_only');
  }
  const validatedConfig = pool.raydiumClmmConfig;
  if (!ammConfig || !validatedConfig || ammConfig.address !== pool.config
    || ammConfig.address !== validatedConfig.address
    || ammConfig.tickSpacing !== pool.tickSpacing
    || ammConfig.tradeFeeRate !== validatedConfig.tradeFeeRate
    || ammConfig.protocolFeeRate !== validatedConfig.protocolFeeRate
    || ammConfig.fundFeeRate !== validatedConfig.fundFeeRate
    || !Number.isInteger(ammConfig.tradeFeeRate)
    || ammConfig.tradeFeeRate < 0 || ammConfig.tradeFeeRate >= Number(c.feeDenominator)) {
    throw new Error('raydium_clmm_amm_config_invalid');
  }
  const amount = BigInt(amountIn);
  if (amount <= 0n || amount > U64_MAX) throw new Error('raydium_clmm_amount_in_invalid');
  const zeroForOne = inputMint === pool.mintA;
  if (!zeroForOne && inputMint !== pool.mintB) throw new Error('raydium_clmm_input_mint_mismatch');
  const spacing = pool.tickSpacing;
  if (!Number.isInteger(spacing) || spacing <= 0) throw new Error('raydium_clmm_tick_spacing_invalid');
  if (!Array.isArray(tickArrays) || tickArrays.length < 1 || tickArrays.length > 7) {
    throw new Error('raydium_clmm_tick_arrays_required');
  }
  const parsed = tickArrays.map((account) => parseTickArray(account, pool, spacing));
  const firstStart = arrayStartIndex(pool.currentTick, spacing);
  const direction = zeroForOne ? -1 : 1;
  parsed.sort((a, b) => direction * (a.startTickIndex - b.startTickIndex));
  const bitmap = tickArrayBitmapValue(pool.tickArrayBitmap);
  const currentInitialized = bitmapHasArray(bitmap, firstStart, spacing);
  const firstNext = currentInitialized ? null
    : nextRaydiumClmmInitializedTickArrayStartIndex(bitmap, firstStart, spacing, zeroForOne);
  if (!currentInitialized && !firstNext.found) {
    throw new Error('raydium_clmm_tick_array_bitmap_has_no_directional_route');
  }
  let expectedStart = currentInitialized ? firstStart : firstNext.startTickIndex;
  const span = c.tickArrayCount * spacing;
  for (let index = 0; index < parsed.length; index += 1) {
    if (parsed[index].startTickIndex !== expectedStart) {
      throw new Error('raydium_clmm_tick_array_bitmap_sequence_mismatch');
    }
    if (index < parsed.length - 1) {
      const next = nextRaydiumClmmInitializedTickArrayStartIndex(bitmap, expectedStart, spacing, zeroForOne);
      if (!next.found) throw new Error('raydium_clmm_tick_array_bitmap_sequence_exhausted');
      expectedStart = next.startTickIndex;
    }
  }
  const allTicks = parsed.flatMap((array) => array.ticks);
  let sqrtPrice = BigInt(pool.sqrtPriceX64Raw);
  let currentTick = pool.currentTick;
  let liquidity = BigInt(pool.liquidityRaw);
  if (sqrtPrice < c.minSqrtPriceX64 || sqrtPrice >= c.maxSqrtPriceX64 || liquidity <= 0n) {
    throw new Error('raydium_clmm_pool_price_or_liquidity_invalid');
  }
  const currentTickLower = raydiumClmmSqrtPriceAtTick(currentTick);
  const currentTickUpper = raydiumClmmSqrtPriceAtTick(Math.min(currentTick + 1, c.maxTick));
  if (sqrtPrice < currentTickLower || sqrtPrice > currentTickUpper) {
    throw new Error('raydium_clmm_pool_tick_price_inconsistent');
  }
  const defaultLimit = zeroForOne ? c.minSqrtPriceX64 + 1n : c.maxSqrtPriceX64 - 1n;
  const limit = sqrtPriceLimitX64 === null ? defaultLimit : BigInt(sqrtPriceLimitX64);
  if (limit <= c.minSqrtPriceX64 || limit >= c.maxSqrtPriceX64
    || (zeroForOne ? limit >= sqrtPrice : limit <= sqrtPrice)) {
    throw new Error('raydium_clmm_sqrt_price_limit_invalid');
  }
  const feeRate = BigInt(ammConfig.tradeFeeRate);
  const feeDenominator = c.feeDenominator;
  let remaining = amount;
  let totalOut = 0n;
  let totalFee = 0n;
  let totalIn = 0n;
  let steps = 0;
  let crossings = 0;
  const crossedTicks = [];
  const coveredEdgeTick = zeroForOne
    ? parsed[parsed.length - 1].startTickIndex
    : parsed[parsed.length - 1].startTickIndex + span;
  const coveredEdge = Math.max(c.minTick, Math.min(c.maxTick, coveredEdgeTick));

  while (remaining > 0n && sqrtPrice !== limit) {
    if (++steps > maxSteps) throw new Error('raydium_clmm_quote_step_limit');
    const nextTick = zeroForOne
      ? allTicks.filter((item) => item.tick <= currentTick).sort((a, b) => b.tick - a.tick)[0]
      : allTicks.filter((item) => item.tick > currentTick).sort((a, b) => a.tick - b.tick)[0];
    const hasInitializedTarget = Boolean(nextTick);
    const targetTick = hasInitializedTarget ? nextTick.tick : coveredEdge;
    const targetSqrt = raydiumClmmSqrtPriceAtTick(targetTick);
    const targetPrice = zeroForOne
      ? (targetSqrt < limit ? limit : targetSqrt)
      : (targetSqrt > limit ? limit : targetSqrt);
    if (targetPrice === sqrtPrice) {
      if (!hasInitializedTarget) throw new Error('raydium_clmm_tick_array_coverage_insufficient');
      const liquidityDelta = zeroForOne ? -nextTick.liquidityNet : nextTick.liquidityNet;
      liquidity += liquidityDelta;
      if (liquidity < 0n || liquidity > U128_MAX) throw new Error('raydium_clmm_liquidity_crossing_invalid');
      currentTick = zeroForOne ? nextTick.tick - 1 : nextTick.tick;
      crossedTicks.push(nextTick.tick);
      crossings += 1;
      if (crossings > 512) throw new Error('raydium_clmm_tick_crossing_limit');
      continue;
    }
    if (liquidity === 0n) {
      if (!hasInitializedTarget) throw new Error('raydium_clmm_zero_liquidity_coverage_exhausted');
      sqrtPrice = targetPrice;
      const liquidityDelta = zeroForOne ? -nextTick.liquidityNet : nextTick.liquidityNet;
      liquidity += liquidityDelta;
      if (liquidity < 0n || liquidity > U128_MAX) throw new Error('raydium_clmm_liquidity_crossing_invalid');
      currentTick = zeroForOne ? nextTick.tick - 1 : nextTick.tick;
      crossedTicks.push(nextTick.tick);
      crossings += 1;
      continue;
    }
    const amountForPrice = remaining * (feeDenominator - feeRate) / feeDenominator;
    const atTarget = deltaAmounts(sqrtPrice, targetPrice, liquidity, zeroForOne, { overflowAsNull: true });
    const reachedTarget = atTarget !== null && amountForPrice >= atTarget.amountIn;
    let stepIn, stepOut, fee;
    if (reachedTarget) {
      stepIn = atTarget.amountIn;
      stepOut = atTarget.amountOut;
      fee = ceilDiv(stepIn * feeRate, feeDenominator - feeRate);
    } else {
      const nextPrice = nextSqrtPriceFromInput(sqrtPrice, liquidity, amountForPrice, zeroForOne);
      if (zeroForOne ? nextPrice < targetPrice : nextPrice > targetPrice) {
        throw new Error('raydium_clmm_swap_step_price_overshoot');
      }
      const partial = deltaAmounts(sqrtPrice, nextPrice, liquidity, zeroForOne);
      stepIn = partial.amountIn;
      stepOut = partial.amountOut;
      fee = remaining - stepIn;
    }
    if (stepIn + fee > remaining) throw new Error('raydium_clmm_swap_step_overconsumed');
    remaining -= stepIn + fee;
    totalIn += stepIn + fee;
    totalOut += stepOut;
    totalFee += fee;
    // The on-chain swap accumulators are u64 even though JS BigInt is not.
    if (totalIn > U64_MAX || totalOut > U64_MAX || totalFee > U64_MAX) {
      throw new Error('raydium_clmm_swap_accumulator_overflow');
    }
    sqrtPrice = reachedTarget ? targetPrice
      : nextSqrtPriceFromInput(sqrtPrice, liquidity, amountForPrice, zeroForOne);
    if (!reachedTarget) break;
    if (hasInitializedTarget && sqrtPrice === targetSqrt) {
      const liquidityDelta = zeroForOne ? -nextTick.liquidityNet : nextTick.liquidityNet;
      liquidity += liquidityDelta;
      if (liquidity < 0n || liquidity > U128_MAX) throw new Error('raydium_clmm_liquidity_crossing_invalid');
      currentTick = zeroForOne ? nextTick.tick - 1 : nextTick.tick;
      crossedTicks.push(nextTick.tick);
      crossings += 1;
    } else if (remaining > 0n) {
      throw new Error(targetPrice === limit ? 'raydium_clmm_sqrt_limit_reached' : 'raydium_clmm_tick_array_coverage_insufficient');
    }
  }
  if (remaining > 0n) throw new Error('raydium_clmm_sqrt_limit_reached');
  if (totalIn !== amount) throw new Error('raydium_clmm_input_not_fully_consumed');
  return {
    protocol: 'raydiumClmm',
    inputMint,
    outputMint: zeroForOne ? pool.mintB : pool.mintA,
    amountInRaw: totalIn.toString(),
    amountOutRaw: totalOut.toString(),
    feeAmountRaw: totalFee.toString(),
    feeRate,
    endingSqrtPriceX64: sqrtPrice.toString(),
    endingTick: currentTick,
    tickArrays: parsed.map((array) => array.address),
    crossedTicks,
    steps,
    quoteKind: 'exact_input_static_fee_classic_spl_no_limit_orders',
    executable: false,
    atomicRoute: false,
  };
}


export function quoteRaydiumClmmSolRoundTrip({
  poolA, ammConfigA, tickArraysA,
  poolB, ammConfigB, tickArraysB,
  amountIn, wrappedSolMint,
}) {
  if (!poolA || !poolB || poolA.poolAddress === poolB.poolAddress) {
    throw new Error('raydium_clmm_round_trip_requires_distinct_pools');
  }
  if (!wrappedSolMint || ![poolA.mintA, poolA.mintB].includes(wrappedSolMint)) {
    throw new Error('raydium_clmm_round_trip_base_mint_mismatch');
  }
  const intermediateMint = poolA.mintA === wrappedSolMint ? poolA.mintB : poolA.mintA;
  if (![poolB.mintA, poolB.mintB].includes(intermediateMint)
    || ![poolB.mintA, poolB.mintB].includes(wrappedSolMint)) {
    throw new Error('raydium_clmm_round_trip_intermediate_mint_mismatch');
  }
  const firstLeg = quoteRaydiumClmmExactIn({
    pool: poolA, ammConfig: ammConfigA, tickArrays: tickArraysA,
    inputMint: wrappedSolMint, amountIn,
  });
  if (firstLeg.outputMint !== intermediateMint) {
    throw new Error('raydium_clmm_round_trip_first_leg_mint_mismatch');
  }
  const secondLeg = quoteRaydiumClmmExactIn({
    pool: poolB, ammConfig: ammConfigB, tickArrays: tickArraysB,
    inputMint: intermediateMint, amountIn: firstLeg.amountOutRaw,
  });
  if (secondLeg.outputMint !== wrappedSolMint) {
    throw new Error('raydium_clmm_round_trip_second_leg_mint_mismatch');
  }
  const grossProfit = BigInt(secondLeg.amountOutRaw) - BigInt(amountIn);
  return {
    protocol: 'raydiumClmm',
    inputMint: wrappedSolMint,
    intermediateMint,
    outputMint: wrappedSolMint,
    amountInRaw: String(amountIn),
    intermediateAmountRaw: firstLeg.amountOutRaw,
    amountOutRaw: secondLeg.amountOutRaw,
    grossProfitRaw: grossProfit.toString(),
    firstLeg,
    secondLeg,
    quoteKind: 'two_pool_sol_round_trip_static_fee_classic_spl_no_limit_orders',
    networkAndPriorityFeesIncluded: false,
    executable: false,
    atomicRoute: false,
  };
}


export function deriveRaydiumClmmTickArrayWindow(pool, inputMint, maxArrays = 7) {
  if (!pool || pool.protocol !== 'raydiumClmm' || pool.network !== 'devnet'
    || pool.basePoolStateValid !== true || pool.raydiumClmmConfigValidated !== true) {
    throw new Error('raydium_clmm_pool_not_quote_ready');
  }
  if (!Number.isInteger(maxArrays) || maxArrays < 1 || maxArrays > 7) {
    throw new Error('raydium_clmm_tick_array_window_size_invalid');
  }
  const zeroForOne = inputMint === pool.mintA;
  if (!zeroForOne && inputMint !== pool.mintB) throw new Error('raydium_clmm_input_mint_mismatch');
  const spacing = pool.tickSpacing;
  const bitmap = tickArrayBitmapValue(pool.tickArrayBitmap);
  const currentStart = arrayStartIndex(pool.currentTick, spacing);
  const currentInitialized = bitmapHasArray(bitmap, currentStart, spacing);
  const firstNext = currentInitialized ? null
    : nextRaydiumClmmInitializedTickArrayStartIndex(bitmap, currentStart, spacing, zeroForOne);
  if (!currentInitialized && !firstNext.found) {
    throw new Error('raydium_clmm_tick_array_bitmap_has_no_directional_route');
  }
  let start = currentInitialized ? currentStart : firstNext.startTickIndex;
  const result = [];
  for (let index = 0; index < maxArrays; index += 1) {
    result.push({
      startTickIndex: start,
      address: deriveRaydiumClmmTickArrayAddress(pool.poolAddress, start),
    });
    const next = nextRaydiumClmmInitializedTickArrayStartIndex(bitmap, start, spacing, zeroForOne);
    if (!next.found) break;
    start = next.startTickIndex;
  }
  return result;
}

export async function fetchRaydiumClmmTickArrayWindows({
  legs, rpcUrl = 'https://api.devnet.solana.com', fetchImpl = globalThis.fetch,
  expectedSlot, maxArraysPerLeg = 7,
}) {
  if (typeof fetchImpl !== 'function' || !rpcUrl.startsWith('https://')) {
    throw new Error('raydium_clmm_rpc_fetch_unavailable');
  }
  if (!Number.isInteger(expectedSlot) || expectedSlot < 1) {
    throw new Error('raydium_clmm_snapshot_slot_required');
  }
  if (!Array.isArray(legs) || legs.length !== 2) throw new Error('raydium_clmm_two_leg_windows_required');
  const derived = legs.map((leg) => ({
    pool: leg.pool,
    inputMint: leg.inputMint,
    entries: deriveRaydiumClmmTickArrayWindow(leg.pool, leg.inputMint, maxArraysPerLeg),
  }));
  const addresses = [...new Set(derived.flatMap((leg) => leg.entries.map((entry) => entry.address)))];
  const response = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
      params: [addresses, {
        encoding: 'base64', commitment: 'confirmed', minContextSlot: expectedSlot,
      }],
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('raydium_clmm_tick_array_rpc_http_' + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error('raydium_clmm_tick_array_rpc_failed');
  const snapshot = payload.result;
  if (!snapshot || snapshot.context?.slot !== expectedSlot || !Array.isArray(snapshot.value)
    || snapshot.value.length !== addresses.length) {
    throw new Error('raydium_clmm_tick_array_snapshot_slot_mismatch');
  }
  const accountMap = new Map();
  addresses.forEach((address, index) => {
    const account = snapshot.value[index];
    if (!account || account.owner !== RAYDIUM_CLMM_QUOTE_CONSTANTS.programId) {
      throw new Error('raydium_clmm_tick_array_missing_or_wrong_owner');
    }
    accountMap.set(address, { address, owner: account.owner, data: account.data });
  });
  return {
    slot: snapshot.context.slot,
    windows: derived.map((leg) => leg.entries.map((entry) => accountMap.get(entry.address))),
  };
}


export async function quoteRaydiumClmmDiscovery({
  discovery, amountInLamports, rpcUrl = 'https://api.devnet.solana.com',
  fetchImpl = globalThis.fetch, maxRoutes = 10,
}) {
  if (!discovery || discovery.network !== 'devnet' || discovery.chain !== 'solana') {
    throw new Error('raydium_clmm_devnet_discovery_required');
  }
  const amount = BigInt(amountInLamports);
  if (amount <= 0n || amount > U64_MAX) throw new Error('raydium_clmm_amount_in_invalid');
  if (discovery.accountDataSnapshotConsistent !== true
    || !Number.isInteger(discovery.accountDataSlot) || discovery.accountDataSlot < 1) {
    return {
      status: 'blocked_snapshot',
      reason: 'Pool, mint, vault and fee configuration accounts do not share one verified RPC slot.',
      quoteCount: 0, quotes: [], errors: [],
    };
  }
  const poolsByAddress = new Map((discovery.pools || []).map((pool) => [pool.poolAddress, pool]));
  const routes = (discovery.routeCandidates || []).filter((route) =>
    route.legA?.protocol === 'raydiumClmm' && route.legB?.protocol === 'raydiumClmm'
      && route.legA?.poolAddress !== route.legB?.poolAddress)
    .slice(0, Math.max(1, Math.min(50, Math.floor(maxRoutes) || 10)));
  if (!routes.length) {
    return {
      status: 'no_routes', snapshotSlot: discovery.accountDataSlot,
      quoteCount: 0, candidateCount: 0, quotes: [], errors: [],
    };
  }
  const quotes = [];
  const errors = [];
  for (const route of routes) {
    const poolA = poolsByAddress.get(route.legA.poolAddress);
    const poolB = poolsByAddress.get(route.legB.poolAddress);
    if (!poolA || !poolB) {
      errors.push({ routeId: route.id, reason: 'raydium_clmm_route_pool_missing' });
      continue;
    }
    try {
      const windows = await fetchRaydiumClmmTickArrayWindows({
        legs: [
          { pool: poolA, inputMint: route.mintIn },
          { pool: poolB, inputMint: route.mintIntermediate },
        ],
        rpcUrl, fetchImpl, expectedSlot: discovery.accountDataSlot,
      });
      const quote = quoteRaydiumClmmSolRoundTrip({
        poolA, ammConfigA: poolA.raydiumClmmConfig, tickArraysA: windows.windows[0],
        poolB, ammConfigB: poolB.raydiumClmmConfig, tickArraysB: windows.windows[1],
        amountIn: amount, wrappedSolMint: route.mintIn,
      });
      quotes.push({
        routeId: route.id,
        poolA: poolA.poolAddress,
        poolB: poolB.poolAddress,
        snapshotSlot: windows.slot,
        quote,
      });
    } catch (error) {
      errors.push({ routeId: route.id, reason: String(error?.message || error).slice(0, 220) });
    }
  }
  quotes.sort((a, b) => {
    const left = BigInt(a.quote.grossProfitRaw), right = BigInt(b.quote.grossProfitRaw);
    return left === right ? 0 : (left > right ? -1 : 1);
  });
  return {
    status: quotes.length ? 'quoted_read_only' : 'no_quote',
    snapshotSlot: discovery.accountDataSlot,
    amountInLamports: amount.toString(),
    candidateCount: routes.length,
    quoteCount: quotes.length,
    bestGrossProfitRaw: quotes[0]?.quote.grossProfitRaw || null,
    quotes,
    errors,
    executionEligible: false,
    paperLedgerEligible: false,
  };
}
