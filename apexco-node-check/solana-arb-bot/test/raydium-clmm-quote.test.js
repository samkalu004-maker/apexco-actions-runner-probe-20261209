import test from 'node:test';
import assert from 'node:assert/strict';
import { decode as decodeBase58, encode as encodeBase58 } from '../src/bs58.js';
import {
  deriveRaydiumClmmTickArrayAddress,
  deriveRaydiumClmmTickArrayWindow,
  fetchRaydiumClmmTickArrayWindows,
  quoteRaydiumClmmDiscovery,
  quoteRaydiumClmmExactIn,
  quoteRaydiumClmmSolRoundTrip,
  raydiumClmmSqrtPriceAtTick,
  RAYDIUM_CLMM_QUOTE_CONSTANTS as C,
  nextRaydiumClmmInitializedTickArrayStartIndex,
} from '../src/raydium-clmm-quote.js';

const key = (n) => encodeBase58(Buffer.alloc(32, n));
function bitmapFor(starts, spacing = 1) {
  const words = Array(16).fill(0n);
  const span = 60 * spacing;
  for (const start of starts) {
    const compressed = Math.trunc(start / span) + 512;
    const bit = Math.abs(compressed);
    words[Math.floor(bit / 64)] |= 1n << BigInt(bit % 64);
  }
  return words.map(String);
}
const putU128 = (data, offset, value) => {
  const n = BigInt(value);
  data.writeBigUInt64LE(n & ((1n << 64n) - 1n), offset);
  data.writeBigUInt64LE(n >> 64n, offset + 8);
};
const putI128 = (data, offset, value) => {
  const n = BigInt(value);
  putU128(data, offset, n < 0n ? (1n << 128n) + n : n);
};
const poolAddress = key(9);
const mintA = key(1), mintB = key(3);
function makePool(overrides = {}) {
  return {
    protocol: 'raydiumClmm',
    network: 'devnet',
    poolAddress,
    mintA,
    mintB,
    tickSpacing: 1,
    currentTick: 1,
    sqrtPriceX64Raw: raydiumClmmSqrtPriceAtTick(1).toString(),
    liquidityRaw: '1000000000000',
    basePoolStateValid: true,
    raydiumClmmConfigValidated: true,
    raydiumClmmConfig: config,
    tickArrayBitmap: bitmapFor([0, -60]),
    config: key(6),
    vaultsValidated: true,
    mintsValidated: true,
    swapEnabled: true,
    seedIndex: 0,
    feeModeValid: true,
    feeOn: 0,
    dynamicFeeEnabled: false,
    dynamicFeeParamsValid: true,
    tokenProgramA: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    tokenProgramB: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    ...overrides,
  };
}
function makeTickArrayFor(address, startTickIndex, { initializedTicks = [], withLimitOrder = false } = {}) {
  const data = Buffer.alloc(C.tickArrayAccountSize);
  Buffer.from(C.tickArrayDiscriminator).copy(data, 0);
  Buffer.from(decodeBase58(address)).copy(data, 8);
  data.writeInt32LE(startTickIndex, 40);
  for (const tick of initializedTicks) {
    const index = (tick.tick - startTickIndex);
    assert.ok(index >= 0 && index < 60);
    const offset = C.tickArrayHeaderSize + index * C.tickStateSize;
    data.writeInt32LE(tick.tick, offset);
    putI128(data, offset + C.tickStateLiquidityNetOffset, tick.liquidityNet || 0n);
    putU128(data, offset + C.tickStateLiquidityGrossOffset, tick.liquidityGross || 1000n);
    if (withLimitOrder) data.writeBigUInt64LE(1n, offset + C.tickStateOrdersAmountOffset);
  }
  data[C.tickArrayInitializedCountOffset] = initializedTicks.length;
  return {
    address: deriveRaydiumClmmTickArrayAddress(address, startTickIndex),
    owner: C.programId,
    data: [data.toString('base64'), 'base64'],
  };
}
const makeTickArray = (startTickIndex, options) => makeTickArrayFor(poolAddress, startTickIndex, options);
const config = { address: key(6), tickSpacing: 1, tradeFeeRate: 3000, protocolFeeRate: 1200, fundFeeRate: 500 };

test('Raydium CLMM tick math matches protocol min, zero and max boundary vectors', () => {
  assert.equal(raydiumClmmSqrtPriceAtTick(C.minTick), C.minSqrtPriceX64);
  assert.equal(raydiumClmmSqrtPriceAtTick(0), C.q64);
  assert.equal(raydiumClmmSqrtPriceAtTick(C.maxTick), C.maxSqrtPriceX64);
  assert.ok(raydiumClmmSqrtPriceAtTick(1) > C.q64);
  assert.ok(raydiumClmmSqrtPriceAtTick(-1) < C.q64);
  assert.throws(() => raydiumClmmSqrtPriceAtTick(C.maxTick + 1), /tick_out_of_range/);
});

test('Raydium CLMM treats target-range u64 overflow as unreachable and quotes the valid partial step', () => {
  const currentTick = 30_001;
  const pool = makePool({
    currentTick,
    sqrtPriceX64Raw: raydiumClmmSqrtPriceAtTick(currentTick).toString(),
    liquidityRaw: '1000000000000000000000000000000',
    tickArrayBitmap: bitmapFor([30_000, 29_940]),
  });
  const arrays = [makeTickArray(30_000), makeTickArray(29_940)];
  const quote = quoteRaydiumClmmExactIn({
    pool, ammConfig: config, inputMint: mintA,
    amountIn: '10000000000', tickArrays: arrays,
  });
  assert.equal(quote.amountInRaw, '10000000000');
  assert.equal(quote.amountOutRaw, '162630325872');
  assert.equal(quote.feeAmountRaw, '1902708033');
  assert.equal(quote.executable, false);
});

test('Raydium CLMM still rejects u64 overflow in the actual partial swap step', () => {
  const currentTick = 30_001;
  const pool = makePool({
    currentTick,
    sqrtPriceX64Raw: raydiumClmmSqrtPriceAtTick(currentTick).toString(),
    liquidityRaw: '1000000000000000000000000000000',
    tickArrayBitmap: bitmapFor([30_000, 29_940]),
  });
  const arrays = [makeTickArray(30_000), makeTickArray(29_940)];
  assert.throws(() => quoteRaydiumClmmExactIn({
    pool, ammConfig: config, inputMint: mintA,
    amountIn: ((1n << 64n) - 1n).toString(), tickArrays: arrays,
  }), /swap_delta_overflow/);
});

test('Raydium CLMM exact-input static-fee quote returns conservative token1 output', () => {
  const arrays = [makeTickArray(0, { initializedTicks: [{ tick: 0, liquidityNet: 0n }] }), makeTickArray(-60)];
  const quote = quoteRaydiumClmmExactIn({
    pool: makePool(), ammConfig: config, inputMint: mintA,
    amountIn: 1_000_000n, tickArrays: arrays,
  });
  assert.equal(quote.amountInRaw, '1000000');
  assert.equal(quote.amountOutRaw, '997098');
  assert.equal(quote.feeAmountRaw, '3000');
  assert.ok(BigInt(quote.amountOutRaw) > 0n);
  assert.ok(BigInt(quote.amountOutRaw) < 1_000_000n);
  assert.ok(BigInt(quote.feeAmountRaw) > 0n);
  assert.equal(quote.quoteKind, 'exact_input_static_fee_classic_spl_no_limit_orders');
  assert.equal(quote.executable, false);
});

test('Raydium CLMM quote crosses initialized ticks and updates directional tick state', () => {
  const arrays = [makeTickArray(0, { initializedTicks: [{ tick: 0, liquidityNet: 1000n }] }), makeTickArray(-60)];
  const quote = quoteRaydiumClmmExactIn({
    pool: makePool(), ammConfig: config, inputMint: mintA,
    amountIn: 100_000_000n, tickArrays: arrays,
  });
  assert.deepEqual(quote.crossedTicks, [0]);
  assert.equal(quote.endingTick, -1);
  assert.equal(quote.amountInRaw, '100000000');
  assert.equal(quote.amountOutRaw, '99700027');
  assert.equal(quote.feeAmountRaw, '300001');
  assert.ok(BigInt(quote.amountOutRaw) > 0n);
});

test('Raydium CLMM quote supports the reverse token direction', () => {
  const arrays = [makeTickArray(0, { initializedTicks: [{ tick: 2, liquidityNet: 0n }] }), makeTickArray(60)];
  const quote = quoteRaydiumClmmExactIn({
    pool: makePool({ tickArrayBitmap: bitmapFor([0, 60]) }), ammConfig: config, inputMint: mintB,
    amountIn: 1_000_000n, tickArrays: arrays,
  });
  assert.equal(quote.outputMint, mintA);
  assert.equal(quote.amountInRaw, '1000000');
  assert.equal(quote.amountOutRaw, '996899');
  assert.equal(quote.feeAmountRaw, '3000');
  assert.ok(BigInt(quote.amountOutRaw) > 0n);
});

test('Raydium CLMM quote rejects dynamic fees, single-sided fees, limit orders and bad tick-array PDAs', () => {
  const arrays = [makeTickArray(0, { initializedTicks: [{ tick: 0, liquidityNet: 0n }] }), makeTickArray(-60)];
  const args = { pool: makePool(), ammConfig: config, inputMint: mintA, amountIn: 1000n, tickArrays: arrays };
  assert.throws(() => quoteRaydiumClmmExactIn({ ...args, pool: makePool({ dynamicFeeEnabled: true }) }), /dynamic_fee_quote_unsupported/);
  assert.throws(() => quoteRaydiumClmmExactIn({ ...args, pool: makePool({ feeOn: 1 }) }), /unsupported_pool_mode/);
  const withOrders = [makeTickArray(0, { initializedTicks: [{ tick: 0, liquidityNet: 0n }], withLimitOrder: true }), makeTickArray(-60)];
  assert.throws(() => quoteRaydiumClmmExactIn({ ...args, tickArrays: withOrders }), /limit_orders_unsupported/);
  const badPda = [{ ...arrays[0], address: key(99) }, arrays[1]];
  assert.throws(() => quoteRaydiumClmmExactIn({ ...args, tickArrays: badPda }), /tick_array_pda_mismatch/);
});

test('Raydium CLMM quote follows sparse initialized arrays from the pool bitmap', () => {
  const args = { pool: makePool(), ammConfig: config, inputMint: mintA, amountIn: 1000n };
  assert.throws(() => quoteRaydiumClmmExactIn({ ...args, tickArrays: [makeTickArray(-60)] }), /bitmap_sequence_mismatch/);
  const sparsePool = makePool({ tickArrayBitmap: bitmapFor([0, -120]) });
  const sparse = quoteRaydiumClmmExactIn({
    ...args, pool: sparsePool, tickArrays: [makeTickArray(0), makeTickArray(-120)],
  });
  assert.equal(sparse.amountInRaw, '1000');
  assert.throws(() => quoteRaydiumClmmExactIn({
    ...args, tickArrays: [makeTickArray(0), makeTickArray(-120)],
  }), /bitmap_sequence_mismatch/);
});


test('Raydium CLMM quote binds fee rates to the exact validated PoolState AmmConfig', () => {
  const arrays = [makeTickArray(0), makeTickArray(-60)];
  const args = { pool: makePool(), ammConfig: config, inputMint: mintA, amountIn: 1000n, tickArrays: arrays };
  assert.throws(() => quoteRaydiumClmmExactIn({
    ...args, ammConfig: { ...config, address: key(7) },
  }), /amm_config_invalid/);
  assert.throws(() => quoteRaydiumClmmExactIn({
    ...args, ammConfig: { ...config, tradeFeeRate: 100 },
  }), /amm_config_invalid/);
  assert.throws(() => quoteRaydiumClmmExactIn({
    ...args, pool: makePool({ vaultsValidated: false }),
  }), /pool_state_not_validated/);
});


test('Raydium CLMM quote rejects a PoolState tick inconsistent with its Q64.64 price', () => {
  const arrays = [makeTickArray(0), makeTickArray(-60)];
  assert.throws(() => quoteRaydiumClmmExactIn({
    pool: makePool({ sqrtPriceX64Raw: raydiumClmmSqrtPriceAtTick(3).toString() }),
    ammConfig: config, inputMint: mintA, amountIn: 1000n, tickArrays: arrays,
  }), /tick_price_inconsistent/);
});


test('Raydium CLMM two-pool SOL round trip quotes leg B from exact leg A output', () => {
  const wrappedSol = 'So11111111111111111111111111111111111111112';
  const intermediate = key(15);
  const firstPool = makePool({
    poolAddress: key(11), mintA: wrappedSol, mintB: intermediate,
  });
  const secondPool = makePool({
    poolAddress: key(12), mintA: intermediate, mintB: wrappedSol,
  });
  const firstLegArrays = [makeTickArrayFor(firstPool.poolAddress, 0), makeTickArrayFor(firstPool.poolAddress, -60)];
  const secondLegArrays = [makeTickArrayFor(secondPool.poolAddress, 0), makeTickArrayFor(secondPool.poolAddress, -60)];
  const route = quoteRaydiumClmmSolRoundTrip({
    poolA: firstPool, ammConfigA: config, tickArraysA: firstLegArrays,
    poolB: secondPool, ammConfigB: config, tickArraysB: secondLegArrays,
    amountIn: 1_000_000n, wrappedSolMint: wrappedSol,
  });
  assert.equal(route.inputMint, wrappedSol);
  assert.equal(route.outputMint, wrappedSol);
  assert.equal(route.firstLeg.amountOutRaw, route.secondLeg.amountInRaw);
  assert.equal(route.intermediateAmountRaw, route.firstLeg.amountOutRaw);
  assert.equal(route.networkAndPriorityFeesIncluded, false);
  assert.equal(route.executable, false);
});


test('Raydium CLMM default bitmap traversal matches protocol bit-scan vectors', () => {
  const words = [1n, 0n, 0n, 0n, 0n, 0n, 9223372036854775808n, 16140901064495857665n, 7n, 1n, 0n, 0n, 0n, 0n, 0n, 9223372036854775808n].map(String);
  const down = [
    nextRaydiumClmmInitializedTickArrayStartIndex(words, 0, 10, true).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, -600, 10, true).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, -1200, 10, true).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, -1800, 10, true).startTickIndex,
  ];
  assert.deepEqual(down, [-600, -1200, -1800, -38400]);
  const up = [
    nextRaydiumClmmInitializedTickArrayStartIndex(words, 0, 10, false).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, 600, 10, false).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, 1200, 10, false).startTickIndex,
    nextRaydiumClmmInitializedTickArrayStartIndex(words, 38400, 10, false).startTickIndex,
  ];
  assert.deepEqual(up, [600, 1200, 38400, 306600]);
});


test('Raydium CLMM derives per-leg bitmap windows and fetches both at one exact RPC slot', async () => {
  const poolA = makePool({ poolAddress: key(21) });
  const poolB = makePool({ poolAddress: key(22) });
  const expectedA = deriveRaydiumClmmTickArrayWindow(poolA, mintA);
  const expectedB = deriveRaydiumClmmTickArrayWindow(poolB, mintA);
  assert.deepEqual(expectedA.map((entry) => entry.startTickIndex), [0, -60]);
  assert.deepEqual(expectedB.map((entry) => entry.startTickIndex), [0, -60]);
  const accountMap = new Map();
  for (const [pool, inputMint] of [[poolA, mintA], [poolB, mintA]]) {
    for (const entry of deriveRaydiumClmmTickArrayWindow(pool, inputMint)) {
      accountMap.set(entry.address, makeTickArrayFor(pool.poolAddress, entry.startTickIndex));
    }
  }
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.method, 'getMultipleAccounts');
    assert.equal(body.params[1].minContextSlot, 123);
    return { ok: true, json: async () => ({ result: {
      context: { slot: 123 }, value: body.params[0].map((address) => {
        const account = accountMap.get(address);
        return account ? { owner: account.owner, data: account.data } : null;
      }),
    } }) };
  };
  const result = await fetchRaydiumClmmTickArrayWindows({
    legs: [{ pool: poolA, inputMint: mintA }, { pool: poolB, inputMint: mintA }],
    expectedSlot: 123, fetchImpl,
  });
  assert.equal(result.slot, 123);
  assert.equal(result.windows.length, 2);
  assert.deepEqual(result.windows.map((window) => window.length), [2, 2]);
  const staleFetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    return { ok: true, json: async () => ({ result: {
      context: { slot: 124 }, value: body.params[0].map(() => null),
    } }) };
  };
  await assert.rejects(fetchRaydiumClmmTickArrayWindows({
    legs: [{ pool: poolA, inputMint: mintA }, { pool: poolB, inputMint: mintA }],
    expectedSlot: 123, fetchImpl: staleFetch,
  }), /snapshot_slot_mismatch/);
});


test('Raydium CLMM discovery quote pipeline requires one exact slot and stays read-only', async () => {
  const poolA = makePool({ poolAddress: key(31), mintA, mintB });
  const poolB = makePool({ poolAddress: key(32), mintA: mintB, mintB: mintA });
  const route = {
    id: 'clmm-a-to-b', mintIn: mintA, mintIntermediate: mintB,
    legA: { protocol: 'raydiumClmm', poolAddress: poolA.poolAddress },
    legB: { protocol: 'raydiumClmm', poolAddress: poolB.poolAddress },
  };
  const accountMap = new Map();
  for (const [pool, inputMint] of [[poolA, mintA], [poolB, mintB]]) {
    for (const entry of deriveRaydiumClmmTickArrayWindow(pool, inputMint)) {
      accountMap.set(entry.address, makeTickArrayFor(pool.poolAddress, entry.startTickIndex));
    }
  }
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    return { ok: true, json: async () => ({ result: {
      context: { slot: 123 }, value: body.params[0].map((address) => {
        const account = accountMap.get(address);
        return account ? { owner: account.owner, data: account.data } : null;
      }),
    } }) };
  };
  const discovery = {
    chain: 'solana', network: 'devnet', accountDataSnapshotConsistent: true,
    accountDataSlot: 123, pools: [poolA, poolB], routeCandidates: [route],
  };
  const result = await quoteRaydiumClmmDiscovery({
    discovery, amountInLamports: '1000000', fetchImpl,
  });
  assert.equal(result.status, 'quoted_read_only');
  assert.equal(result.quoteCount, 1);
  assert.equal(result.quotes[0].quote.firstLeg.amountOutRaw, result.quotes[0].quote.secondLeg.amountInRaw);
  assert.equal(result.executionEligible, false);
  assert.equal(result.paperLedgerEligible, false);
  const blocked = await quoteRaydiumClmmDiscovery({
    discovery: { ...discovery, accountDataSnapshotConsistent: false },
    amountInLamports: '1000000', fetchImpl,
  });
  assert.equal(blocked.status, 'blocked_snapshot');
});
