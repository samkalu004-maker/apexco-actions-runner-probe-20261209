import { encode as encodeBase58 } from './bs58.js';
import { derivePumpPoolAuthority, PUMP_SWAP_PROGRAM_ID } from './solana-pda.js';

export const PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR = [149, 8, 156, 202, 160, 252, 176, 217];
export const PUMP_FEES_CONFIG_DISCRIMINATOR = [143, 52, 146, 187, 219, 123, 76, 155];
export const PUMP_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const PUMP_SOL_LIKE_QUOTE_MINTS = new Set([
  '11111111111111111111111111111111',
  'So11111111111111111111111111111111111111112',
  '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP',
]);
const MAYHEM_MARKET_CAP_SUPPLY = 1_000_000_000_000_000n;

function readU32(data, offset) { return data.readUInt32LE(offset); }
function readU64(data, offset) { return data.readBigUInt64LE(offset); }
function readU128(data, offset) {
  const low = data.readBigUInt64LE(offset);
  const high = data.readBigUInt64LE(offset + 8);
  return (high << 64n) + low;
}
function readPubkey(data, offset) {
  const bytes = data.subarray(offset, offset + 32);
  if (bytes.length !== 32) throw new Error('truncated_pubkey');
  return encodeBase58(bytes);
}
function fee(amount, basisPoints) {
  if (amount < 0n || basisPoints < 0n) throw new Error('negative_fee_input');
  return (amount * basisPoints + 9_999n) / 10_000n;
}
function parseFees(data, offset) {
  return {
    lpFeeBps: readU64(data, offset),
    protocolFeeBps: readU64(data, offset + 8),
    creatorFeeBps: readU64(data, offset + 16),
  };
}
function sumFees(fees) {
  return fees.lpFeeBps + fees.protocolFeeBps + fees.creatorFeeBps;
}

export function decodePumpSwapGlobalConfig(encoded) {
  const data = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);
  if (data.length < 949 || !data.subarray(0, 8).equals(Buffer.from(PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR))) {
    throw new Error('invalid_pumpswap_global_config');
  }
  return {
    lpFeeBasisPoints: readU64(data, 40),
    protocolFeeBasisPoints: readU64(data, 48),
    coinCreatorFeeBasisPoints: readU64(data, 313),
    creatorFeeConfigurable: data[940] === 1,
    maxConfigurableCreatorFeeBps: readU64(data, 941),
    buybackFeeRecipients: Array.from({ length: 8 }, (_, i) => readPubkey(data, 643 + i * 32)),
  };
}

export function decodePumpFeeConfig(encoded) {
  const data = Buffer.isBuffer(encoded) ? encoded : Buffer.from(encoded);
  if (data.length < 65 || !data.subarray(0, 8).equals(Buffer.from(PUMP_FEES_CONFIG_DISCRIMINATOR))) {
    throw new Error('invalid_pump_fee_config');
  }
  let offset = 65; // discriminator + bump + admin + flat fees
  const flatFees = parseFees(data, 41);
  const readTiers = () => {
    if (offset + 4 > data.length) throw new Error('truncated_fee_tiers');
    const count = readU32(data, offset);
    offset += 4;
    if (count > 64 || offset + count * 40 > data.length) throw new Error('invalid_fee_tier_count');
    const tiers = [];
    for (let i = 0; i < count; i += 1) {
      tiers.push({ marketCapLamportsThreshold: readU128(data, offset), fees: parseFees(data, offset + 16) });
      offset += 40;
    }
    return tiers;
  };
  const feeTiers = readTiers();
  const stableFeeTiers = readTiers();
  if (offset + 24 > data.length) throw new Error('truncated_exotic_flat_fees');
  const exoticFlatFees = parseFees(data, offset);
  return { flatFees, feeTiers, stableFeeTiers, exoticFlatFees };
}

function calculateFeeTier(feeTiers, marketCap) {
  if (!Array.isArray(feeTiers) || feeTiers.length === 0) throw new Error('pump_fee_tiers_unavailable');
  if (marketCap < feeTiers[0].marketCapLamportsThreshold) return feeTiers[0].fees;
  for (let i = feeTiers.length - 1; i >= 0; i -= 1) {
    if (marketCap >= feeTiers[i].marketCapLamportsThreshold) return feeTiers[i].fees;
  }
  return feeTiers[0].fees;
}

function feesForPool(pool, globalConfig, feeConfig, effectiveQuoteReserve) {
  const baseMint = pool.mintA;
  const isPumpPool = pool.creator === derivePumpPoolAuthority(baseMint).address;
  let fees;
  if (!isPumpPool) {
    fees = feeConfig.flatFees;
  } else if (PUMP_SOL_LIKE_QUOTE_MINTS.has(pool.mintB)) {
    const supply = pool.mayhemMode ? MAYHEM_MARKET_CAP_SUPPLY : BigInt(pool.mintASupplyRaw || '0');
    const baseReserve = BigInt(pool.reserveA);
    if (supply <= 0n || baseReserve <= 0n) throw new Error('pump_market_cap_inputs_missing');
    const marketCap = effectiveQuoteReserve * supply / baseReserve;
    fees = calculateFeeTier(feeConfig.feeTiers, marketCap);
  } else if (pool.mintB === PUMP_USDC_MINT) {
    fees = calculateFeeTier(feeConfig.stableFeeTiers.length ? feeConfig.stableFeeTiers : feeConfig.feeTiers,
      effectiveQuoteReserve * BigInt(pool.mintASupplyRaw || '0') / BigInt(pool.reserveA));
  } else {
    const exotic = feeConfig.exoticFlatFees;
    fees = sumFees(exotic) === 0n ? feeConfig.flatFees : exotic;
  }
  let creatorFeeBps = fees.creatorFeeBps;
  if (globalConfig.creatorFeeConfigurable && BigInt(pool.creatorFeeBps || '0') > 0n) {
    creatorFeeBps = BigInt(pool.creatorFeeBps);
    if (creatorFeeBps > globalConfig.maxConfigurableCreatorFeeBps) {
      throw new Error('pump_creator_fee_exceeds_global_limit');
    }
  }
  if (pool.coinCreator === '11111111111111111111111111111111') creatorFeeBps = 0n;
  if (creatorFeeBps < 0n || creatorFeeBps > 10_000n) throw new Error('pump_creator_fee_out_of_range');
  return { lpFeeBps: fees.lpFeeBps, protocolFeeBps: fees.protocolFeeBps, creatorFeeBps };
}

function quoteBuyExactQuoteIn(pool, amountIn, globalConfig, feeConfig) {
  const baseReserve = BigInt(pool.reserveA);
  const quoteReserve = BigInt(pool.reserveB);
  const virtualQuote = BigInt(pool.virtualQuoteReservesRaw || '0');
  const effectiveQuoteReserve = quoteReserve + virtualQuote;
  if (baseReserve <= 0n || effectiveQuoteReserve <= 0n || amountIn <= 0n) throw new Error('invalid_pumpswap_buy_reserves');
  const fees = feesForPool(pool, globalConfig, feeConfig, effectiveQuoteReserve);
  const totalBps = sumFees(fees);
  if (totalBps >= 10_000n) throw new Error('pumpswap_fee_rate_out_of_range');
  let netQuoteForSwap = amountIn * 10_000n / (10_000n + totalBps);
  if (netQuoteForSwap <= 1n) throw new Error('pumpswap_quote_budget_too_small');
  const lpFee = fee(netQuoteForSwap, fees.lpFeeBps);
  const protocolFee = fee(netQuoteForSwap, fees.protocolFeeBps);
  const creatorFee = fee(netQuoteForSwap, fees.creatorFeeBps);
  const excess = netQuoteForSwap + lpFee + protocolFee + creatorFee - amountIn;
  if (excess > 0n) netQuoteForSwap -= excess;
  if (netQuoteForSwap <= 1n) throw new Error('pumpswap_quote_budget_too_small');
  // One raw quote unit is shaved as a conservative rounding guard, matching the SDK's buy quote path.
  const quoteForCurve = netQuoteForSwap - 1n;
  const baseOut = baseReserve * quoteForCurve / (effectiveQuoteReserve + quoteForCurve);
  if (baseOut <= 0n || baseOut > baseReserve) throw new Error('pumpswap_buy_output_invalid');
  return { amountIn, baseOut, netQuoteForSwap, fees, feeLamports: lpFee + protocolFee + creatorFee, effectiveQuoteReserve };
}

function quoteSellBase(pool, baseIn, globalConfig, feeConfig) {
  const baseReserve = BigInt(pool.reserveA);
  const quoteReserve = BigInt(pool.reserveB);
  const virtualQuote = BigInt(pool.virtualQuoteReservesRaw || '0');
  const effectiveQuoteReserve = quoteReserve + virtualQuote;
  const feeBuckets = BigInt(pool.protocolFeesRaw || '0') + BigInt(pool.creatorFeesRaw || '0');
  if (baseReserve <= 0n || effectiveQuoteReserve <= 0n || baseIn <= 0n || quoteReserve < feeBuckets) {
    throw new Error('invalid_pumpswap_sell_reserves');
  }
  const fees = feesForPool(pool, globalConfig, feeConfig, effectiveQuoteReserve);
  const grossQuoteOut = effectiveQuoteReserve * baseIn / (baseReserve + baseIn);
  const lpFee = fee(grossQuoteOut, fees.lpFeeBps);
  const protocolFee = fee(grossQuoteOut, fees.protocolFeeBps);
  const creatorFee = fee(grossQuoteOut, fees.creatorFeeBps);
  const realQuoteReserves = quoteReserve - feeBuckets;
  const quoteOutWithoutLpFee = grossQuoteOut - lpFee;
  if (realQuoteReserves < quoteOutWithoutLpFee) throw new Error('pumpswap_real_quote_reserves_insufficient');
  const netQuoteOut = grossQuoteOut - lpFee - protocolFee - creatorFee;
  if (netQuoteOut <= 0n) throw new Error('pumpswap_sell_output_nonpositive');
  return { baseIn, grossQuoteOut, netQuoteOut, fees, feeLamports: lpFee + protocolFee + creatorFee, effectiveQuoteReserve };
}

export function quotePumpSwapRoundTrip({
  buyPool, sellPool, amountInLamports, globalConfig, feeConfig,
  slippageBps = 50, networkFeeBudgetLamports = 0n,
  priorityFeeBudgetLamports = 0n, jitoTipBudgetLamports = 0n,
}) {
  const amountIn = BigInt(amountInLamports);
  if (!buyPool || !sellPool || buyPool.protocol !== 'pumpSwap' || sellPool.protocol !== 'pumpSwap'
    || buyPool.programId !== PUMP_SWAP_PROGRAM_ID || sellPool.programId !== PUMP_SWAP_PROGRAM_ID) {
    throw new Error('pumpswap_pool_pair_required');
  }
  if (buyPool.poolAddress === sellPool.poolAddress || buyPool.mintA !== sellPool.mintA
    || buyPool.mintB !== sellPool.mintB || buyPool.mintB !== 'So11111111111111111111111111111111111111112') {
    throw new Error('pumpswap_pool_pair_mismatch');
  }
  for (const pool of [buyPool, sellPool]) {
    if (pool.status !== 'pool_vault_mint_balance_validated' || pool.vaultsValidated !== true
      || pool.mintsValidated !== true || pool.executionTokenStandardSupported !== true
      || pool.cashbackCoin === true || pool.holderReward === true || pool.vaultAuthorityValidated !== true) {
      throw new Error('pumpswap_pool_not_quote_eligible');
    }
  }
  if (!globalConfig || !feeConfig) throw new Error('pumpswap_fee_config_unavailable');
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error('invalid_slippage_bps');
  }
  const buy = quoteBuyExactQuoteIn(buyPool, amountIn, globalConfig, feeConfig);
  const sell = quoteSellBase(sellPool, buy.baseOut, globalConfig, feeConfig);
  const netProfitLamports = sell.netQuoteOut - amountIn;
  const costBudgets = [BigInt(networkFeeBudgetLamports), BigInt(priorityFeeBudgetLamports), BigInt(jitoTipBudgetLamports)];
  if (costBudgets.some((value) => value < 0n)) throw new Error('negative_cost_budget');
  const totalCosts = costBudgets.reduce((sum, value) => sum + value, 0n);
  const netAfterCostsLamports = netProfitLamports - totalCosts;
  const minIntermediateOut = buy.baseOut * BigInt(10_000 - slippageBps) / 10_000n;
  const minimumReturn = sell.netQuoteOut * BigInt(10_000 - slippageBps) / 10_000n;
  if (minIntermediateOut <= 0n || minimumReturn <= 0n) throw new Error('minimum_output_rounds_to_zero');
  return {
    amountInLamports: amountIn.toString(),
    intermediateOutRaw: buy.baseOut.toString(),
    returnLamports: sell.netQuoteOut.toString(),
    netProfitLamports: netProfitLamports.toString(),
    totalCostBudgetLamports: totalCosts.toString(),
    netAfterCostsLamports: netAfterCostsLamports.toString(),
    minimumIntermediateOut: minIntermediateOut.toString(),
    minimumReturn: minimumReturn.toString(),
    buy: {
      effectiveQuoteReserveRaw: buy.effectiveQuoteReserve.toString(),
      netQuoteForSwapRaw: buy.netQuoteForSwap.toString(),
      fees: Object.fromEntries(Object.entries(buy.fees).map(([k, v]) => [k, v.toString()])),
      feeLamports: buy.feeLamports.toString(),
    },
    sell: {
      effectiveQuoteReserveRaw: sell.effectiveQuoteReserve.toString(),
      grossQuoteOutRaw: sell.grossQuoteOut.toString(),
      fees: Object.fromEntries(Object.entries(sell.fees).map(([k, v]) => [k, v.toString()])),
      feeLamports: sell.feeLamports.toString(),
    },
    quoteSource: 'decoded_pumpswap_pool_and_pump_fees_state',
    executable: false,
    atomicRoute: false,
  };
}
