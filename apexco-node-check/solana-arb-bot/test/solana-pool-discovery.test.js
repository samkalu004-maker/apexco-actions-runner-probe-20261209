import test from 'node:test';
import assert from 'node:assert/strict';
import { decode as decodeBase58, encode as encodeBase58 } from '../src/bs58.js';
import { derivePumpSwapFeeConfig, derivePumpSwapGlobalConfig, derivePumpSwapPool, PUMP_FEES_PROGRAM_ID, PUMP_SWAP_PROGRAM_ID } from '../src/solana-pda.js';
import { PUMP_FEES_CONFIG_DISCRIMINATOR, PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR } from '../src/pump-swap-quote.js';
import {
  decodeDiscoveredPool,
  scanDevnetPools,
  SOLANA_DEVNET_PROGRAMS,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SOLANA_DEVNET_GENESIS_HASH,
  WRAPPED_SOL_MINT,
  discoverSolanaRoundTripCandidates,
  decodeRaydiumClmmAmmConfig,
  deriveRaydiumClmmAmmConfigAddress,
  RAYDIUM_CLMM_AMM_CONFIG_LAYOUT,
} from '../src/solana-pool-discovery.js';

const key = (n) => encodeBase58(Buffer.alloc(32, n));
const quoteMint = key(3);
const putKey = (data, offset, value) => Buffer.from(decodeBase58(value)).copy(data, offset);

function orcaPoolData() {
  const spec = SOLANA_DEVNET_PROGRAMS.orcaWhirlpool;
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  data.writeUInt16LE(64, spec.tickSpacingOffset);
  data.writeInt32LE(-128, spec.tickOffset);
  putKey(data, spec.mintAOffset, key(1));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.mintBOffset, quoteMint);
  putKey(data, spec.vaultBOffset, key(4));
  return data;
}
function tokenMint() {
  const data = Buffer.alloc(82);
  data.writeBigUInt64LE(1_000_000n, 36);
  data[44] = 6;
  data[45] = 1;
  return { owner: SPL_TOKEN_PROGRAM_ID, data: [data.toString('base64'), 'base64'] };
}
function tokenAccount(mint, amount, authority = key(99)) {
  const data = Buffer.alloc(165);
  putKey(data, 0, mint);
  putKey(data, 32, authority);
  data.writeBigUInt64LE(BigInt(amount), 64);
  data[108] = 1;
  return { owner: SPL_TOKEN_PROGRAM_ID, data: [data.toString('base64'), 'base64'] };
}

test('Orca Devnet pool decoder enforces program owner, discriminator and identity layout', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.orcaWhirlpool;
  const pool = decodeDiscoveredPool('orcaWhirlpool', key(9), spec.programId, orcaPoolData());
  assert.equal(pool.network, 'devnet');
  assert.equal(pool.mintA, key(1));
  assert.equal(pool.mintB, key(3));
  assert.equal(pool.vaultA, key(2));
  assert.equal(pool.tickSpacing, 64);
  assert.equal(pool.executable, false);
  assert.equal(pool.atomicRoute, false);
  assert.throws(() => decodeDiscoveredPool('orcaWhirlpool', key(9), key(8), orcaPoolData()), /owner_mismatch/);
  const corrupt = orcaPoolData(); corrupt[0] ^= 0xff;
  assert.throws(() => decodeDiscoveredPool('orcaWhirlpool', key(9), spec.programId, corrupt), /discriminator_mismatch/);
});

test('Devnet pool scan verifies token-vault owner, mint and nonzero reserves', async () => {
  const spec = SOLANA_DEVNET_PROGRAMS.orcaWhirlpool;
  const poolAddress = key(9);
  const poolData = orcaPoolData();
  const vaults = new Map([
    [key(1), tokenMint()],
    [key(2), tokenAccount(key(1), 5000)],
    [key(3), tokenMint()],
    [key(4), tokenAccount(key(3), 9000)],
  ]);
  const calls = [];
  let pumpSwapFilters = null;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.method);
    if (body.method === 'getGenesisHash') {
      return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
    }
    if (body.method === 'getProgramAccounts') {
      const programId = body.params[0];
      if (programId === spec.programId) pumpSwapFilters = body.params[1].filters;
      return { ok: true, json: async () => ({
        result: {
          context: { slot: 777 },
          value: programId === spec.programId
            ? [{ pubkey: poolAddress, account: { owner: spec.programId, data: [poolData.toString('base64'), 'base64'] } }]
            : [],
        },
      }) };
    }
    if (body.method === 'getMultipleAccounts') {
      return { ok: true, json: async () => ({
        result: { value: body.params[0].map((address) => vaults.get(address) || null) },
      }) };
    }
    throw new Error('unexpected RPC method ' + body.method);
  };
  const result = await scanDevnetPools({ fetchImpl, rpcUrl: 'https://devnet.example.invalid' });
  assert.equal(result.pools.length, 1);
  assert.equal(result.pools[0].poolAddress, poolAddress);
  assert.equal(result.pools[0].vaultsValidated, true);
  assert.equal(result.pools[0].vaultAuthorityValidated, false);
  assert.equal(result.pools[0].status, 'pool_vault_mint_balance_validated');
  assert.equal(result.pools[0].mintsValidated, true);
  assert.equal(result.pools[0].decimalsA, 6);
  assert.equal(result.pools[0].mintASupplyRaw, '1000000');
  assert.equal(result.pools[0].reserveA, '5000');
  assert.equal(result.pools[0].discoverySlot, 777);
  const route = result.routeCandidates[0];
  if (route) {
    assert.ok(route.legA.vaultA && route.legA.vaultB);
    assert.ok(route.legB.vaultA && route.legB.vaultB);
    assert.ok(route.legA.creator && Number.isInteger(route.legA.index));
  }
  assert.equal(result.executableRouteCount, 0);
  assert.ok(calls.includes('getProgramAccounts'));
  assert.ok(calls.includes('getMultipleAccounts'));
});

test('PumpSwap pool decoder uses the official IDL layout and stays non-executable', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.pumpSwap;
  const baseMint = key(1);
  const quoteMint = key(3);
  const creator = key(7);
  const index = 42;
  const derivedPool = derivePumpSwapPool(index, creator, baseMint, quoteMint);
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  data[spec.bumpOffset] = derivedPool.bump;
  data.writeUInt16LE(index, spec.indexOffset);
  putKey(data, spec.creatorOffset, creator);
  putKey(data, spec.mintAOffset, baseMint);
  putKey(data, spec.mintBOffset, key(3));
  putKey(data, spec.lpMintOffset, key(5));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.vaultBOffset, key(4));
  putKey(data, spec.coinCreatorOffset, key(6));
  data.writeBigUInt64LE(900n, spec.lpSupplyOffset);
  data.writeBigUInt64LE(1200n, spec.virtualQuoteReservesOffset);
  data.writeBigUInt64LE(25n, spec.creatorFeeBpsOffset);
  data.writeBigUInt64LE(77n, spec.protocolFeesOffset);
  data.writeBigUInt64LE(33n, spec.creatorFeesOffset);
  const pool = decodeDiscoveredPool('pumpSwap', derivedPool.address, spec.programId, data);
  assert.equal(pool.venue, 'pump_swap');
  assert.equal(pool.mintA, key(1));
  assert.equal(pool.mintB, key(3));
  assert.equal(pool.virtualQuoteReservesRaw, '1200');
  assert.equal(pool.creatorFeeBps, '25');
  assert.equal(pool.creator, creator);
  assert.equal(pool.index, index);
  assert.equal(pool.bump, derivedPool.bump);
  assert.equal(pool.lpSupplyRaw, '900');
  assert.equal(pool.protocolFeesRaw, '77');
  assert.equal(pool.creatorFeesRaw, '33');
  assert.equal(pool.executable, false);
  assert.throws(
    () => decodeDiscoveredPool('pumpSwap', key(99), spec.programId, data),
    /pumpswap_pool_pda_mismatch/
  );
});

test('unsupported protocols cannot be mislabeled as executable pools', () => {
  assert.equal(SOLANA_DEVNET_PROGRAMS.pumpFunBondingCurve, undefined);
  assert.throws(() => decodeDiscoveredPool('fomo', key(1), key(2), Buffer.alloc(100)), /unsupported_protocol_decoder/);
});


test('pool discovery refuses an RPC endpoint that is not Solana Devnet', async () => {
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method !== 'getGenesisHash') throw new Error('no further RPC calls are allowed');
    return { ok: true, json: async () => ({ result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }) };
  };
  await assert.rejects(
    scanDevnetPools({ fetchImpl, rpcUrl: 'https://wrong-cluster.example.invalid' }),
    /rpc_cluster_mismatch/,
  );
});


test('Meteora DLMM decoder matches the pinned LbPair identity offsets and rejects unsupported token programs', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.meteoraDlmm;
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  data.writeInt32LE(42, spec.activeBinOffset);
  data[spec.statusOffset] = 0;
  putKey(data, spec.mintAOffset, key(1));
  putKey(data, spec.mintBOffset, key(3));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.vaultBOffset, key(4));
  putKey(data, spec.oracleOffset, key(5));
  const pool = decodeDiscoveredPool('meteoraDlmm', key(9), spec.programId, data);
  assert.equal(pool.activeBinId, 42);
  assert.equal(pool.oracle, key(5));
  assert.equal(pool.mintA, key(1));
  assert.equal(pool.vaultB, key(4));
  assert.equal(pool.executable, false);
  data[spec.token2022FlagOffsets[0]] = 1;
  assert.throws(() => decodeDiscoveredPool('meteoraDlmm', key(9), spec.programId, data), /token2022_not_supported/);
  data[spec.token2022FlagOffsets[0]] = 0;
  data[spec.statusOffset] = 1;
  assert.throws(() => decodeDiscoveredPool('meteoraDlmm', key(9), spec.programId, data), /pool_disabled/);
});

test('Raydium CLMM decoder checks PoolState offsets, tick spacing and program owner', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  putKey(data, spec.configOffset, key(6));
  putKey(data, spec.mintAOffset, key(1));
  putKey(data, spec.mintBOffset, key(3));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.vaultBOffset, key(4));
  putKey(data, spec.observationOffset, key(5));
  data.writeUInt16LE(10, spec.tickSpacingOffset);
  data.writeBigUInt64LE(5_000_000n, spec.liquidityOffset);
  data.writeBigUInt64LE(2n, spec.liquidityOffset + 8);
  data.writeBigUInt64LE(1n, spec.sqrtPriceX64Offset + 8);
  data.writeInt32LE(-10, spec.currentTickOffset);
  data.writeBigUInt64LE(5n, spec.tickArrayBitmapOffset);
  const pool = decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data);
  assert.equal(pool.config, key(6));
  assert.equal(pool.observation, key(5));
  assert.equal(pool.tickSpacing, 10);
  assert.equal(pool.tickArrayBitmap.length, 16);
  assert.equal(pool.tickArrayBitmap[0], '5');
  assert.equal(pool.liquidityRaw, ((2n << 64n) + 5_000_000n).toString());
  assert.equal(pool.sqrtPriceX64Raw, (1n << 64n).toString());
  assert.equal(pool.currentTick, -10);
  assert.equal(pool.swapEnabled, true);
  assert.equal(pool.basePoolStateValid, true);
  assert.equal(pool.dynamicFeeEnabled, false);
  assert.equal(pool.dynamicFeeParamsValid, true);
  assert.equal(pool.feeModeValid, true);
  assert.equal(pool.tickStateValid, true);
  assert.equal(pool.mintA, key(1));
  assert.equal(pool.vaultB, key(4));
  assert.equal(pool.executable, false);
  assert.throws(() => decodeDiscoveredPool('raydiumClmm', key(9), key(8), data), /owner_mismatch/);
  data.writeUInt16LE(0, spec.tickSpacingOffset);
  assert.throws(() => decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data), /invalid_raydium_tick_spacing/);
});

test('pool decoders reject truncated data and allow documented Meteora trailing extensions', () => {
  for (const [protocol, spec] of Object.entries(SOLANA_DEVNET_PROGRAMS)) {
    const minimumSize = spec.variableSize ? spec.minDataSize : spec.dataSize;
    assert.throws(
      () => decodeDiscoveredPool(protocol, key(9), spec.programId, Buffer.alloc(minimumSize - 1)),
      /account_size_mismatch/,
      protocol,
    );
    if (protocol === 'meteoraDlmm') {
      const extended = Buffer.alloc(minimumSize + 64);
      Buffer.from(spec.discriminator).copy(extended, 0);
      putKey(extended, spec.mintAOffset, key(1));
      putKey(extended, spec.mintBOffset, key(3));
      putKey(extended, spec.vaultAOffset, key(2));
      putKey(extended, spec.vaultBOffset, key(4));
      putKey(extended, spec.oracleOffset, key(5));
      assert.doesNotThrow(
        () => decodeDiscoveredPool(protocol, key(9), spec.programId, extended),
        protocol,
      );
    } else if (!spec.variableSize) {
      assert.throws(
        () => decodeDiscoveredPool(protocol, key(9), spec.programId, Buffer.alloc(spec.dataSize + 1)),
        /account_size_mismatch/,
        protocol,
      );
    }
  }
});


test('pool discovery drops a pool when a vault mint does not match pool state', async () => {
  const spec = SOLANA_DEVNET_PROGRAMS.orcaWhirlpool;
  const poolAddress = key(9);
  const poolData = orcaPoolData();
  const accounts = new Map([
    [key(1), tokenMint()],
    [key(2), tokenAccount(key(3), 5000)],
    [key(3), tokenMint()],
    [key(4), tokenAccount(key(3), 9000)],
  ]);
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'getGenesisHash') {
      return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
    }
    if (body.method === 'getProgramAccounts') {
      return { ok: true, json: async () => ({
        result: { context: { slot: 778 }, value: [{
          pubkey: poolAddress,
          account: { owner: spec.programId, data: [poolData.toString('base64'), 'base64'] },
        }] },
      }) };
    }
    if (body.method === 'getMultipleAccounts') {
      return { ok: true, json: async () => ({
        result: { value: body.params[0].map(address => accounts.get(address) || null) },
      }) };
    }
    throw new Error('unexpected RPC method ' + body.method);
  };
  const result = await scanDevnetPools({ fetchImpl, rpcUrl: 'https://devnet.example.invalid' });
  assert.equal(result.pools.length, 0);
  assert.equal(result.executableRouteCount, 0);
  assert.ok(result.errors.some(error => error.pool === poolAddress
    && error.reason === 'vault_owner_mint_or_balance_validation_failed'));
});

test('pool discovery fails closed on Devnet RPC HTTP and JSON-RPC errors', async () => {
  const httpFailure = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(
    scanDevnetPools({ fetchImpl: httpFailure, rpcUrl: 'https://devnet.example.invalid' }),
    /RPC HTTP 503/,
  );
  const rpcFailure = async () => ({
    ok: true,
    json: async () => ({ error: { message: 'upstream unavailable' } }),
  });
  await assert.rejects(
    scanDevnetPools({ fetchImpl: rpcFailure, rpcUrl: 'https://devnet.example.invalid' }),
    /upstream unavailable/,
  );
});


test('SOL round-trip discovery joins two distinct validated pools but never claims execution', () => {
  const intermediate = key(44);
  const base = {
    chain: 'solana', network: 'devnet',
    status: 'pool_vault_mint_balance_validated',
    vaultsValidated: true, vaultAuthorityValidated: false, mintsValidated: true,
    decimalsA: 9, decimalsB: 6,
  };
  const pools = [
    { ...base, poolAddress: key(10), programId: key(20), protocol: 'raydiumClmm', venue: 'raydium_clmm',
      basePoolStateValid: true, raydiumClmmConfigValidated: true,
      mintA: WRAPPED_SOL_MINT, mintB: intermediate, reserveA: '10000000000', reserveB: '5000000000' },
    { ...base, poolAddress: key(11), programId: key(21), protocol: 'orcaWhirlpool', venue: 'orca',
      mintA: intermediate, mintB: WRAPPED_SOL_MINT, reserveA: '5100000000', reserveB: '10000000000' },
    { ...base, poolAddress: key(12), programId: key(22), protocol: 'meteoraDlmm', venue: 'meteora_dlmm',
      mintA: intermediate, mintB: key(13), reserveA: '1000', reserveB: '2000' },
  ];
  const routes = discoverSolanaRoundTripCandidates(pools);
  assert.equal(routes.length, 2); // Both pool directions are candidates; neither is executable.
  assert.equal(routes[0].mintIn, WRAPPED_SOL_MINT);
  assert.equal(routes[0].mintIntermediate, intermediate);
  assert.equal(routes[0].mintOut, WRAPPED_SOL_MINT);
  assert.equal(routes[0].legA.reserveInRaw, '10000000000');
  assert.equal(routes[0].legA.reserveOutRaw, '5000000000');
  assert.equal(routes[0].legB.reserveInRaw, '5100000000');
  assert.equal(routes[0].legB.reserveOutRaw, '10000000000');
  assert.equal(routes[0].legA.effectiveReserveInRaw, '10000000000');
  assert.equal(routes[0].legB.effectiveReserveOutRaw, '10000000000');
  assert.equal(routes[0].atomicRoute, false);
  assert.equal(routes[0].executable, false);
  assert.equal(routes[0].status, 'candidate_quote_adapter_required');
});

test('SOL round-trip discovery excludes pools without verified vault and mint identity', () => {
  const intermediate = key(45);
  const base = {
    chain: 'solana', network: 'devnet',
    status: 'pool_vault_mint_balance_validated',
    vaultsValidated: true, vaultAuthorityValidated: false, mintsValidated: true,
    decimalsA: 9, decimalsB: 6,
  };
  const pools = [
    { ...base, poolAddress: key(30), programId: key(31), mintA: WRAPPED_SOL_MINT, mintB: intermediate, reserveA: '100', reserveB: '200' },
    { ...base, poolAddress: key(32), programId: key(33), mintA: intermediate, mintB: WRAPPED_SOL_MINT, reserveA: '200', reserveB: '100' },
    { ...base, poolAddress: key(34), programId: key(35), mintA: intermediate, mintB: WRAPPED_SOL_MINT, reserveA: '200', reserveB: '100', vaultsValidated: false },
  ];
  const routes = discoverSolanaRoundTripCandidates(pools);
  assert.equal(routes.length, 2);
  assert.ok(routes.some((route) => route.legB.poolAddress === key(32)));
});


test('PumpSwap decoder accepts legacy pools with omitted appended fields', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.pumpSwap;
  const baseMint = key(11);
  const quoteMint = key(12);
  const creator = key(13);
  const index = 9;
  const derived = derivePumpSwapPool(index, creator, baseMint, quoteMint);
  const current = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(current, 0);
  current[spec.bumpOffset] = derived.bump;
  current.writeUInt16LE(index, spec.indexOffset);
  putKey(current, spec.creatorOffset, creator);
  putKey(current, spec.mintAOffset, baseMint);
  putKey(current, spec.mintBOffset, quoteMint);
  putKey(current, spec.lpMintOffset, key(14));
  putKey(current, spec.vaultAOffset, key(15));
  putKey(current, spec.vaultBOffset, key(16));
  putKey(current, spec.coinCreatorOffset, key(17));
  current.writeBigUInt64LE(500n, spec.lpSupplyOffset);

  const legacy = current.subarray(0, 245);
  const pool = decodeDiscoveredPool('pumpSwap', derived.address, spec.programId, legacy);
  assert.equal(pool.index, index);
  assert.equal(pool.bump, derived.bump);
  assert.equal(pool.virtualQuoteReservesRaw, '0');
  assert.equal(pool.creatorFeeBps, '0');
  assert.equal(pool.holderReward, false);
  assert.equal(pool.protocolFeesRaw, '0');
  assert.equal(pool.creatorFeesRaw, '0');
});

test('SOL route candidates use signed PumpSwap virtual quote reserves', () => {
  const intermediate = key(46);
  const base = {
    chain: 'solana', network: 'devnet',
    status: 'pool_vault_mint_balance_validated',
    vaultsValidated: true, vaultAuthorityValidated: true, mintsValidated: true,
    decimalsA: 6, decimalsB: 9,
  };
  const pools = [
    { ...base, poolAddress: key(50), programId: key(60), protocol: 'pumpSwap',
      mintA: intermediate, mintB: WRAPPED_SOL_MINT,
      reserveA: '5000000', reserveB: '10000000000', virtualQuoteReservesRaw: '-1000000000' },
    { ...base, poolAddress: key(51), programId: key(61), protocol: 'pumpSwap',
      mintA: intermediate, mintB: WRAPPED_SOL_MINT,
      reserveA: '5100000', reserveB: '10000000000', virtualQuoteReservesRaw: '200000000' },
  ];
  const routes = discoverSolanaRoundTripCandidates(pools);
  assert.equal(routes.length, 2);
  assert.equal(routes[0].legA.reserveInRaw, '10000000000');
  assert.equal(routes[0].legA.effectiveReserveInRaw, '9000000000');
  assert.equal(routes[0].legA.virtualQuoteReservesRaw, '-1000000000');
  assert.equal(routes[0].legB.reserveOutRaw, '10000000000');
  assert.equal(routes[0].legB.effectiveReserveOutRaw, '10200000000');
  assert.equal(routes[0].executable, false);
});


test('Devnet scan decodes PumpSwap fee state and produces amount-specific quotes when configured', async () => {
  const spec = SOLANA_DEVNET_PROGRAMS.pumpSwap;
  const intermediate = key(50);
  const creatorA = key(70);
  const creatorB = key(71);
  const indexA = 1;
  const indexB = 2;
  const derivedA = derivePumpSwapPool(indexA, creatorA, intermediate, WRAPPED_SOL_MINT);
  const derivedB = derivePumpSwapPool(indexB, creatorB, intermediate, WRAPPED_SOL_MINT);
  const poolA = derivedA.address;
  const poolB = derivedB.address;
  const vaultA = key(60);
  const vaultB = key(61);
  const vaultC = key(62);
  const vaultD = key(63);
  const makePool = (index, creator, bump, baseVault, quoteVault) => {
    const data = Buffer.alloc(spec.dataSize);
    Buffer.from(spec.discriminator).copy(data, 0);
    data[8] = bump;
    data.writeUInt16LE(index, 9);
    putKey(data, spec.creatorOffset, creator);
    putKey(data, spec.mintAOffset, intermediate);
    putKey(data, spec.mintBOffset, WRAPPED_SOL_MINT);
    putKey(data, spec.vaultAOffset, baseVault);
    putKey(data, spec.vaultBOffset, quoteVault);
    putKey(data, spec.coinCreatorOffset, '11111111111111111111111111111111');
    data.writeBigUInt64LE(0n, spec.virtualQuoteReservesOffset);
    data.writeBigUInt64LE(0n, spec.creatorFeeBpsOffset);
    data.writeBigUInt64LE(0n, spec.protocolFeesOffset);
    data.writeBigUInt64LE(0n, spec.creatorFeesOffset);
    return data;
  };
  const globalData = Buffer.alloc(949);
  Buffer.from(PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR).copy(globalData, 0);
  const feeData = Buffer.alloc(97);
  Buffer.from(PUMP_FEES_CONFIG_DISCRIMINATOR).copy(feeData, 0);
  feeData.writeBigUInt64LE(20n, 41);
  feeData.writeBigUInt64LE(5n, 49);
  feeData.writeBigUInt64LE(10n, 57);
  feeData.writeUInt32LE(0, 65);
  feeData.writeUInt32LE(0, 69);
  const globalAddress = derivePumpSwapGlobalConfig().address;
  const feeAddress = derivePumpSwapFeeConfig().address;
  const poolDataA = makePool(indexA, creatorA, derivedA.bump, vaultA, vaultB);
  // A 245-byte legacy Pool account must be discoverable alongside the current layout.
  const poolDataB = makePool(indexB, creatorB, derivedB.bump, vaultC, vaultD).subarray(0, 245);
  const accountMap = new Map([
    [poolA, { owner: spec.programId, data: [poolDataA.toString('base64'), 'base64'] }],
    [poolB, { owner: spec.programId, data: [poolDataB.toString('base64'), 'base64'] }],
    [intermediate, tokenMint()],
    [WRAPPED_SOL_MINT, tokenMint()],
    [vaultA, tokenAccount(intermediate, 1_000_000_000, poolA)],
    [vaultB, tokenAccount(WRAPPED_SOL_MINT, 1_000_000_000, poolA)],
    [vaultC, tokenAccount(intermediate, 1_000_000_000, poolB)],
    [vaultD, tokenAccount(WRAPPED_SOL_MINT, 1_100_000_000, poolB)],
    [globalAddress, { owner: PUMP_SWAP_PROGRAM_ID, data: [globalData.toString('base64'), 'base64'] }],
    [feeAddress, { owner: PUMP_FEES_PROGRAM_ID, data: [feeData.toString('base64'), 'base64'] }],
  ]);
  let pumpSwapFilters = null;
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'getGenesisHash') {
      return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
    }
    if (body.method === 'getProgramAccounts') {
      const programId = body.params[0];
      if (programId === spec.programId) pumpSwapFilters = body.params[1].filters;
      return { ok: true, json: async () => ({
        result: {
          context: { slot: 900 },
          value: programId === spec.programId ? [
            { pubkey: poolA, account: { owner: spec.programId, data: [poolDataA.toString('base64'), 'base64'] } },
            { pubkey: poolB, account: { owner: spec.programId, data: [poolDataB.toString('base64'), 'base64'] } },
          ] : [],
        },
      }) };
    }
    if (body.method === 'getMultipleAccounts') {
      return { ok: true, json: async () => ({
        result: { context: { slot: 900 }, value: body.params[0].map((address) => accountMap.get(address) || null) },
      }) };
    }
    throw new Error('unexpected RPC method ' + body.method);
  };
  const result = await scanDevnetPools({
    fetchImpl, rpcUrl: 'https://devnet.example.invalid', quoteInputLamports: '10000000',
  });
  assert.equal(result.pools.length, 2);
  assert.equal(pumpSwapFilters.some((filter) => Object.hasOwn(filter, 'dataSize')), false);
  assert.equal(result.pools.some((pool) => pool.poolAddress === poolB), true);
  assert.equal(result.pools[0].vaultAuthorityValidated, true);
  assert.equal(result.pumpSwapQuoteStatus.globalConfigAvailable, true);
  assert.equal(result.pumpSwapQuoteStatus.feeConfigAvailable, true);
  assert.equal(result.pumpSwapQuoteStatus.quoteInputConfigured, true);
  assert.equal(result.pumpSwapQuoteStatus.quoteCount, 2);
  assert.equal(result.pumpSwapQuoteStatus.snapshotConsistent, true);
  assert.equal(result.pumpSwapQuoteStatus.accountDataSlot, 900);
  assert.equal(result.pumpSwapQuotes.length, 2);
  assert.equal(result.pumpSwapQuotes[0].quote.executable, false);
  assert.ok(result.pumpSwapQuotes.some((item) => BigInt(item.quote.netProfitLamports) > 0n));
});


test('Meteora Devnet scan records reserve token-account authority against the pool PDA', async () => {
  const spec = SOLANA_DEVNET_PROGRAMS.meteoraDlmm;
  const poolAddress = key(90);
  const poolData = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(poolData, 0);
  poolData.writeInt32LE(42, spec.activeBinOffset);
  putKey(poolData, spec.mintAOffset, key(1));
  putKey(poolData, spec.mintBOffset, key(3));
  putKey(poolData, spec.vaultAOffset, key(2));
  putKey(poolData, spec.vaultBOffset, key(4));
  putKey(poolData, spec.oracleOffset, key(5));

  for (const [authority, expected] of [[poolAddress, true], [key(99), false]]) {
    const accounts = new Map([
      [key(1), tokenMint()],
      [key(2), tokenAccount(key(1), 5000, authority)],
      [key(3), tokenMint()],
      [key(4), tokenAccount(key(3), 9000, authority)],
    ]);
    let meteoraFilters = null;
    const fetchImpl = async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.method === 'getGenesisHash') {
        return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
      }
      if (body.method === 'getProgramAccounts') {
        const programId = body.params[0];
        if (programId === spec.programId) meteoraFilters = body.params[1].filters;
        return { ok: true, json: async () => ({
          result: {
            context: { slot: 901 },
            value: programId === spec.programId ? [{
              pubkey: poolAddress,
              account: { owner: spec.programId, data: [poolData.toString('base64'), 'base64'] },
            }] : [],
          },
        }) };
      }
      if (body.method === 'getMultipleAccounts') {
        return { ok: true, json: async () => ({
          result: { context: { slot: 901 }, value: body.params[0].map(address => accounts.get(address) || null) },
        }) };
      }
      throw new Error('unexpected RPC method ' + body.method);
    };
    const result = await scanDevnetPools({ fetchImpl, rpcUrl: 'https://devnet.example.invalid' });
    assert.equal(result.pools.length, 1);
    assert.equal(meteoraFilters.some(filter => Object.hasOwn(filter, 'dataSize')), false);
    assert.equal(result.pools[0].vaultAuthorityA, authority);
    assert.equal(result.pools[0].vaultAuthorityB, authority);
    assert.equal(result.pools[0].vaultAuthorityValidated, expected);
    assert.equal(
      result.errors.some(error => error.pool === poolAddress && error.reason === 'meteora_reserve_authority_mismatch'),
      !expected,
    );
  }
});

test('SOL route discovery excludes Meteora pools until both reserve authorities match the pool', () => {
  const intermediate = key(91);
  const base = {
    chain: 'solana', network: 'devnet',
    status: 'pool_vault_mint_balance_validated',
    vaultsValidated: true, mintsValidated: true,
    decimalsA: 9, decimalsB: 6,
  };
  const pools = [
    { ...base, poolAddress: key(92), programId: key(93), protocol: 'orcaWhirlpool', venue: 'orca',
      mintA: WRAPPED_SOL_MINT, mintB: intermediate, reserveA: '1000', reserveB: '2000' },
    { ...base, poolAddress: key(94), programId: key(95), protocol: 'meteoraDlmm', venue: 'meteora_dlmm',
      mintA: intermediate, mintB: WRAPPED_SOL_MINT, reserveA: '2100', reserveB: '1100',
      vaultAuthorityValidated: false },
  ];
  assert.equal(discoverSolanaRoundTripCandidates(pools).length, 0);
  pools[1].vaultAuthorityValidated = true;
  const candidates = discoverSolanaRoundTripCandidates(pools);
  assert.equal(candidates.length, 2);
  assert.ok(candidates.every((route) => route.legA.protocol !== route.legB.protocol));
  assert.ok(candidates.every((route) => [route.legA.protocol, route.legB.protocol].includes('meteoraDlmm')));
});


test('Raydium CLMM AmmConfig decoder validates owner, discriminator, fee rates and pool spacing', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  const layout = RAYDIUM_CLMM_AMM_CONFIG_LAYOUT;
  const data = Buffer.alloc(layout.dataSize);
  Buffer.from(layout.discriminator).copy(data, 0);
  const configPda = deriveRaydiumClmmAmmConfigAddress(7);
  data[layout.bumpOffset] = configPda.bump;
  data.writeUInt16LE(configPda.index, layout.indexOffset);
  data.writeUInt32LE(1200, layout.protocolFeeRateOffset);
  data.writeUInt32LE(2500, layout.tradeFeeRateOffset);
  data.writeUInt16LE(10, layout.tickSpacingOffset);
  data.writeUInt32LE(500, layout.fundFeeRateOffset);
  const decoded = decodeRaydiumClmmAmmConfig(spec.programId, data, configPda.address);
  assert.deepEqual(decoded, { address: configPda.address, bump: configPda.bump, index: 7,
    protocolFeeRate: 1200, tradeFeeRate: 2500, tickSpacing: 10, fundFeeRate: 500, feeDenominator: 1_000_000 });
  assert.throws(() => decodeRaydiumClmmAmmConfig(key(1), data, configPda.address), /owner_mismatch/);
  assert.throws(() => decodeRaydiumClmmAmmConfig(spec.programId, data, key(99)), /pda_mismatch/);
  const badBump = Buffer.from(data); badBump[layout.bumpOffset] ^= 1;
  assert.throws(() => decodeRaydiumClmmAmmConfig(spec.programId, badBump, configPda.address), /bump_mismatch/);
  const bad = Buffer.from(data); bad[0] ^= 1;
  assert.throws(() => decodeRaydiumClmmAmmConfig(spec.programId, bad, configPda.address), /discriminator_mismatch/);
  data.writeUInt32LE(1_000_000, layout.tradeFeeRateOffset);
  assert.throws(() => decodeRaydiumClmmAmmConfig(spec.programId, data, configPda.address), /fee_or_spacing_invalid/);
  data.writeUInt32LE(700_000, layout.protocolFeeRateOffset);
  data.writeUInt32LE(400_000, layout.fundFeeRateOffset);
  data.writeUInt32LE(2500, layout.tradeFeeRateOffset);
  assert.throws(() => decodeRaydiumClmmAmmConfig(spec.programId, data, configPda.address), /fee_or_spacing_invalid/);
});


test('SOL round-trip discovery excludes Raydium CLMM until base state and AmmConfig are validated', () => {
  const intermediate = key(110);
  const base = {
    chain: 'solana', network: 'devnet', status: 'pool_vault_mint_balance_validated',
    vaultsValidated: true, mintsValidated: true, decimalsA: 9, decimalsB: 6,
  };
  const pools = [
    { ...base, poolAddress: key(111), programId: SOLANA_DEVNET_PROGRAMS.raydiumClmm.programId,
      protocol: 'raydiumClmm', mintA: WRAPPED_SOL_MINT, mintB: intermediate,
      reserveA: '100000', reserveB: '200000', basePoolStateValid: true, raydiumClmmConfigValidated: false },
    { ...base, poolAddress: key(112), programId: SOLANA_DEVNET_PROGRAMS.raydiumClmm.programId,
      protocol: 'raydiumClmm', mintA: intermediate, mintB: WRAPPED_SOL_MINT,
      reserveA: '210000', reserveB: '110000', basePoolStateValid: true, raydiumClmmConfigValidated: true },
  ];
  assert.equal(discoverSolanaRoundTripCandidates(pools).length, 0);
  pools[0].raydiumClmmConfigValidated = true;
  assert.equal(discoverSolanaRoundTripCandidates(pools).length, 2);
  pools[0].basePoolStateValid = false;
  assert.equal(discoverSolanaRoundTripCandidates(pools).length, 0);
});


test('Devnet scan fetches and validates the Raydium CLMM AmmConfig linked by PoolState', async () => {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  const poolAddress = key(90), configPda = deriveRaydiumClmmAmmConfigAddress(0), configAddress = configPda.address, mintA = WRAPPED_SOL_MINT, mintB = key(3);
  const poolData = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(poolData, 0);
  putKey(poolData, spec.configOffset, configAddress);
  putKey(poolData, spec.mintAOffset, mintA);
  putKey(poolData, spec.mintBOffset, mintB);
  putKey(poolData, spec.vaultAOffset, key(2));
  putKey(poolData, spec.vaultBOffset, key(4));
  putKey(poolData, spec.observationOffset, key(5));
  poolData.writeUInt16LE(10, spec.tickSpacingOffset);
  poolData.writeBigUInt64LE(5_000_000n, spec.liquidityOffset);
  poolData.writeBigUInt64LE(1n, spec.sqrtPriceX64Offset + 8);
  poolData.writeInt32LE(-10, spec.currentTickOffset);

  const configData = Buffer.alloc(RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.dataSize);
  Buffer.from(RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.discriminator).copy(configData, 0);
  configData[RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.bumpOffset] = configPda.bump;
  configData.writeUInt16LE(configPda.index, RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.indexOffset);
  configData.writeUInt32LE(1200, RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.protocolFeeRateOffset);
  configData.writeUInt32LE(2500, RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.tradeFeeRateOffset);
  configData.writeUInt16LE(10, RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.tickSpacingOffset);
  configData.writeUInt32LE(500, RAYDIUM_CLMM_AMM_CONFIG_LAYOUT.fundFeeRateOffset);
  const accounts = new Map([
    [poolAddress, { owner: spec.programId, data: [poolData.toString('base64'), 'base64'] }],
    [configAddress, { owner: spec.programId, data: [configData.toString('base64'), 'base64'] }],
    [mintA, tokenMint()], [mintB, tokenMint()],
    [key(2), tokenAccount(mintA, 5_000_000, poolAddress)],
    [key(4), tokenAccount(mintB, 7_000_000, poolAddress)],
  ]);
  const requestedAccountKeys = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'getGenesisHash') {
      return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
    }
    if (body.method === 'getProgramAccounts') {
      const programId = body.params[0];
      return { ok: true, json: async () => ({
        result: { context: { slot: 990 }, value: programId === spec.programId ? [{
          pubkey: poolAddress, account: { owner: spec.programId, data: [poolData.toString('base64'), 'base64'] },
        }] : [] },
      }) };
    }
    if (body.method === 'getMultipleAccounts') {
      requestedAccountKeys.push(...body.params[0]);
      return { ok: true, json: async () => ({
        result: { context: { slot: 990 }, value: body.params[0].map(address => accounts.get(address) || null) },
      }) };
    }
    throw new Error('unexpected RPC method ' + body.method);
  };
  const result = await scanDevnetPools({ fetchImpl, rpcUrl: 'https://devnet.example.invalid' });
  assert.equal(result.pools.length, 1);
  assert.equal(result.pools[0].raydiumClmmConfigValidated, true, JSON.stringify({ config: result.pools[0].config, expectedConfig: configAddress, requestedAccountKeys, configError: result.pools[0].raydiumClmmConfigError, errors: result.errors }));
  assert.equal(result.accountDataSnapshotConsistent, true);
  assert.equal(result.accountDataSlot, 990);
  assert.equal(result.pools[0].raydiumClmmConfig.tradeFeeRate, 2500);
  assert.equal(result.pools[0].basePoolStateValid, true);
  assert.equal(result.pools[0].raydiumClmmQuoteEligible, false);
  assert.equal(result.errors.some(error => error.protocol === 'raydiumClmm_config'), false);
});


test('Raydium CLMM decoder distinguishes valid dynamic-fee pools from malformed fee state', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  putKey(data, spec.configOffset, key(6));
  putKey(data, spec.mintAOffset, key(1));
  putKey(data, spec.mintBOffset, key(3));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.vaultBOffset, key(4));
  putKey(data, spec.observationOffset, key(5));
  data.writeUInt16LE(10, spec.tickSpacingOffset);
  data.writeBigUInt64LE(100n, spec.liquidityOffset);
  data.writeBigUInt64LE(1n, spec.sqrtPriceX64Offset + 8);
  const offset = spec.dynamicFeeInfoOffset;
  data.writeUInt16LE(5, offset);
  data.writeUInt16LE(30, offset + 2);
  data.writeUInt16LE(5000, offset + 4);
  data.writeUInt32LE(1000, offset + 6);
  data.writeUInt32LE(100000, offset + 10);
  data.writeInt32LE(0, offset + 14);
  data.writeUInt32LE(0, offset + 18);
  data.writeUInt32LE(0, offset + 22);
  data.writeBigUInt64LE(1_700_000_000n, offset + 26);
  const pool = decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data);
  assert.equal(pool.dynamicFeeEnabled, true);
  assert.equal(pool.dynamicFeeParamsValid, true);
  assert.equal(pool.basePoolStateValid, true);
  assert.equal(pool.dynamicFeeInfo.lastUpdateTimestamp, '1700000000');
  data.writeUInt16LE(0, offset);
  const invalid = decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data);
  assert.equal(invalid.dynamicFeeEnabled, true);
  assert.equal(invalid.dynamicFeeParamsValid, false);
  assert.equal(invalid.basePoolStateValid, false);
});


test('Raydium CLMM base-state gate rejects out-of-range tick and sqrt price', () => {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  const data = Buffer.alloc(spec.dataSize);
  Buffer.from(spec.discriminator).copy(data, 0);
  putKey(data, spec.configOffset, key(6));
  putKey(data, spec.mintAOffset, key(1));
  putKey(data, spec.mintBOffset, key(3));
  putKey(data, spec.vaultAOffset, key(2));
  putKey(data, spec.vaultBOffset, key(4));
  putKey(data, spec.observationOffset, key(5));
  data.writeUInt16LE(10, spec.tickSpacingOffset);
  data.writeBigUInt64LE(100n, spec.liquidityOffset);
  data.writeBigUInt64LE(1n, spec.sqrtPriceX64Offset + 8);
  data.writeInt32LE(443637, spec.currentTickOffset);
  const invalidTick = decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data);
  assert.equal(invalidTick.tickStateValid, false);
  assert.equal(invalidTick.basePoolStateValid, false);
  data.writeInt32LE(0, spec.currentTickOffset);
  data.writeBigUInt64LE(0n, spec.sqrtPriceX64Offset + 8);
  const invalidPrice = decodeDiscoveredPool('raydiumClmm', key(9), spec.programId, data);
  assert.equal(invalidPrice.tickStateValid, false);
  assert.equal(invalidPrice.basePoolStateValid, false);
});
