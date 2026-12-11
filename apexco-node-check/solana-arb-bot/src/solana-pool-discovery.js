import { decode as decodeBase58, encode as encodeBase58 } from './bs58.js';
import { derivePumpSwapFeeConfig, derivePumpSwapGlobalConfig, derivePumpSwapPool, findProgramAddress, PUMP_FEES_PROGRAM_ID, PUMP_SWAP_PROGRAM_ID } from './solana-pda.js';
import { decodePumpFeeConfig, decodePumpSwapGlobalConfig, quotePumpSwapRoundTrip } from './pump-swap-quote.js';

export const SOLANA_DEVNET_PROGRAMS = Object.freeze({
  orcaWhirlpool: {
    venue: 'orca',
    programId: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
    dataSize: 653,
    discriminator: [63, 149, 209, 12, 225, 128, 99, 9],
    mintAOffset: 101,
    vaultAOffset: 133,
    mintBOffset: 181,
    vaultBOffset: 213,
    tickSpacingOffset: 41,
    tickOffset: 81,
  },
  meteoraDlmm: {
    venue: 'meteora_dlmm',
    programId: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    dataSize: 904,
    minDataSize: 904,
    variableSize: true,
    discriminator: [33, 11, 49, 98, 181, 101, 177, 13],
    mintAOffset: 88,
    mintBOffset: 120,
    vaultAOffset: 152,
    vaultBOffset: 184,
    oracleOffset: 552,
    activeBinOffset: 76,
    statusOffset: 82,
    token2022FlagOffsets: [880, 881],
  },
  raydiumClmm: {
    venue: 'raydium_clmm',
    programId: 'DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH',
    dataSize: 1544,
    discriminator: [247, 237, 227, 245, 215, 195, 222, 70],
    mintAOffset: 73,
    mintBOffset: 105,
    vaultAOffset: 137,
    vaultBOffset: 169,
    configOffset: 9,
    observationOffset: 201,
    tickSpacingOffset: 235,
    liquidityOffset: 237,
    sqrtPriceX64Offset: 253,
    currentTickOffset: 269,
    statusOffset: 389,
    feeOnOffset: 390,
    seedIndexOffset: 391,
    tickArrayBitmapOffset: 904,
    dynamicFeeInfoOffset: 1096,
    dynamicFeeInfoSize: 80,
  },
  pumpSwap: {
    venue: 'pump_swap',
    programId: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    dataSize: 287,
    variableSize: true,
    minDataSize: 245,
    discriminator: [241, 154, 109, 4, 17, 177, 109, 188],
    mintAOffset: 43,
    mintBOffset: 75,
    lpMintOffset: 107,
    vaultAOffset: 139,
    vaultBOffset: 171,
    bumpOffset: 8,
    indexOffset: 9,
    creatorOffset: 11,
    lpSupplyOffset: 203,
    coinCreatorOffset: 211,
    virtualQuoteReservesOffset: 245,
    creatorFeeBpsOffset: 261,
    mayhemFlagOffset: 243,
    cashbackFlagOffset: 244,
    holderRewardFlagOffset: 270,
    protocolFeesOffset: 271,
    creatorFeesOffset: 279,
  },
});

export const SOLANA_DEVNET_DEFERRED_PROTOCOLS = Object.freeze({
  pumpFunBondingCurve: {
    programIds: ['6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P'],
    status: 'decoder_not_verified',
    reason: 'Bonding-curve discovery requires mint-to-PDA derivation and Token-2022-aware route support.',
  },
  fomo: {
    programIds: [],
    status: 'unsupported',
    reason: 'No verified program ID and deployed account IDL has been approved for this integration.',
  },
  gmgn: {
    programIds: [],
    status: 'discovery_only',
    reason: 'GMGN is an analytics/discovery surface, not a verified Solana DEX CPI program.',
  },
});

export const RAYDIUM_CLMM_AMM_CONFIG_LAYOUT = Object.freeze({
  dataSize: 117,
  discriminator: [218, 244, 33, 104, 203, 203, 43, 111],
  bumpOffset: 8,
  indexOffset: 9,
  protocolFeeRateOffset: 43,
  tradeFeeRateOffset: 47,
  tickSpacingOffset: 51,
  fundFeeRateOffset: 53,
  feeDenominator: 1_000_000,
});

export function deriveRaydiumClmmAmmConfigAddress(index) {
  if (!Number.isInteger(index) || index < 0 || index > 0xffff) throw new Error('raydium_clmm_config_index_invalid');
  const indexBytes = Buffer.alloc(2);
  indexBytes.writeUInt16BE(index);
  const derived = findProgramAddress([Buffer.from('amm_config'), indexBytes], SOLANA_DEVNET_PROGRAMS.raydiumClmm.programId);
  return { address: encodeBase58(derived.address), bump: derived.bump, index };
}

export function decodeRaydiumClmmAmmConfig(owner, encodedData, address) {
  const spec = SOLANA_DEVNET_PROGRAMS.raydiumClmm;
  if (owner !== spec.programId) throw new Error('raydium_clmm_config_owner_mismatch');
  const data = Buffer.isBuffer(encodedData) ? encodedData : Buffer.from(encodedData, 'base64');
  const layout = RAYDIUM_CLMM_AMM_CONFIG_LAYOUT;
  if (data.length !== layout.dataSize) throw new Error('raydium_clmm_config_size_mismatch');
  if (!data.subarray(0, 8).equals(Buffer.from(layout.discriminator))) {
    throw new Error('raydium_clmm_config_discriminator_mismatch');
  }
  const index = data.readUInt16LE(layout.indexOffset);
  const expectedPda = deriveRaydiumClmmAmmConfigAddress(index);
  if (address !== expectedPda.address) throw new Error('raydium_clmm_config_pda_mismatch');
  if (data[layout.bumpOffset] !== expectedPda.bump) throw new Error('raydium_clmm_config_bump_mismatch');
  const protocolFeeRate = data.readUInt32LE(layout.protocolFeeRateOffset);
  const tradeFeeRate = data.readUInt32LE(layout.tradeFeeRateOffset);
  const tickSpacing = data.readUInt16LE(layout.tickSpacingOffset);
  const fundFeeRate = data.readUInt32LE(layout.fundFeeRateOffset);
  if (!tickSpacing || tickSpacing > 1000 || tradeFeeRate >= layout.feeDenominator
    || protocolFeeRate + fundFeeRate > layout.feeDenominator) {
    throw new Error('raydium_clmm_config_fee_or_spacing_invalid');
  }
  return { address, bump: expectedPda.bump, index, protocolFeeRate, tradeFeeRate, tickSpacing, fundFeeRate,
    feeDenominator: layout.feeDenominator };
}

export const SOLANA_DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';
export const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const validKey = (value) => {
  if (typeof value !== 'string' || value.length < 32 || value.length > 44) return false;
  try {
    const bytes = decodeBase58(value);
    return bytes.length === 32 && encodeBase58(bytes) === value;
  } catch { return false; }
}
const readKey = (data, offset) => {
  const bytes = data.subarray(offset, offset + 32);
  if (bytes.length !== 32) throw new Error('truncated pubkey field');
  return encodeBase58(bytes);
};
const readU16 = (data, offset) => data.readUInt16LE(offset);
const readI32 = (data, offset) => data.readInt32LE(offset);
const readU128 = (data, offset) => data.readBigUInt64LE(offset) | (data.readBigUInt64LE(offset + 8) << 64n);

export function decodeDiscoveredPool(protocolKey, address, owner, encodedData) {
  const spec = SOLANA_DEVNET_PROGRAMS[protocolKey];
  if (!spec) throw new Error('unsupported_protocol_decoder');
  if (owner !== spec.programId) throw new Error('pool_owner_mismatch');
  if (!validKey(address)) throw new Error('invalid_pool_address');
  const data = Buffer.isBuffer(encodedData) ? encodedData : Buffer.from(encodedData, 'base64');
  if (spec.variableSize ? data.length < spec.minDataSize : data.length !== spec.dataSize) {
    throw new Error('pool_account_size_mismatch');
  }
  if (!data.subarray(0, 8).equals(Buffer.from(spec.discriminator))) throw new Error('pool_discriminator_mismatch');

  const mintA = readKey(data, spec.mintAOffset);
  const mintB = readKey(data, spec.mintBOffset);
  const vaultA = readKey(data, spec.vaultAOffset);
  const vaultB = readKey(data, spec.vaultBOffset);
  if (mintA === mintB || vaultA === vaultB) throw new Error('pool_pair_identity_invalid');

  const pool = {
    chain: 'solana',
    network: 'devnet',
    venue: spec.venue,
    protocol: protocolKey,
    programId: spec.programId,
    poolAddress: address,
    mintA,
    mintB,
    vaultA,
    vaultB,
    executable: false,
    atomicRoute: false,
    status: 'pool_identity_discovered',
    quoteReady: false,
    reason: 'Pool identity is validated; protocol quote, remaining-account derivation and atomic Devnet simulation are still required.',
  };
  if (protocolKey === 'orcaWhirlpool') {
    pool.tickSpacing = readU16(data, spec.tickSpacingOffset);
    pool.currentTick = readI32(data, spec.tickOffset);
    if (pool.tickSpacing <= 0) throw new Error('invalid_orca_tick_spacing');
  } else if (protocolKey === 'meteoraDlmm') {
    pool.activeBinId = readI32(data, spec.activeBinOffset);
    pool.oracle = readKey(data, spec.oracleOffset);
    if (data[spec.statusOffset] !== 0) throw new Error('meteora_pool_disabled');
    if (spec.token2022FlagOffsets.some((offset) => data[offset] !== 0)) {
      throw new Error('meteora_token2022_not_supported_by_current_adapter');
    }
  } else if (protocolKey === 'raydiumClmm') {
    pool.config = readKey(data, spec.configOffset);
    pool.observation = readKey(data, spec.observationOffset);
    pool.tickSpacing = readU16(data, spec.tickSpacingOffset);
    if (pool.tickSpacing <= 0) throw new Error('invalid_raydium_tick_spacing');
    pool.liquidityRaw = readU128(data, spec.liquidityOffset).toString();
    pool.sqrtPriceX64Raw = readU128(data, spec.sqrtPriceX64Offset).toString();
    pool.currentTick = readI32(data, spec.currentTickOffset);
    pool.statusBits = data[spec.statusOffset];
    pool.swapEnabled = (pool.statusBits & 0x10) === 0;
    pool.feeOn = data[spec.feeOnOffset];
    pool.seedIndex = data.readUInt16LE(spec.seedIndexOffset);
    pool.tickArrayBitmap = Array.from({ length: 16 }, (_, index) =>
      data.readBigUInt64LE(spec.tickArrayBitmapOffset + index * 8).toString());
    const feeOffset = spec.dynamicFeeInfoOffset;
    const dynamicFeeInfo = {
      filterPeriod: data.readUInt16LE(feeOffset),
      decayPeriod: data.readUInt16LE(feeOffset + 2),
      reductionFactor: data.readUInt16LE(feeOffset + 4),
      dynamicFeeControl: data.readUInt32LE(feeOffset + 6),
      maxVolatilityAccumulator: data.readUInt32LE(feeOffset + 10),
      tickSpacingIndexReference: data.readInt32LE(feeOffset + 14),
      volatilityReference: data.readUInt32LE(feeOffset + 18),
      volatilityAccumulator: data.readUInt32LE(feeOffset + 22),
      lastUpdateTimestamp: data.readBigUInt64LE(feeOffset + 26).toString(),
    };
    pool.dynamicFeeInfoRaw = data.subarray(feeOffset,
      feeOffset + spec.dynamicFeeInfoSize).toString('hex');
    pool.dynamicFeeEnabled = Object.values(dynamicFeeInfo).some((value) => BigInt(value) !== 0n);
    pool.dynamicFeeParamsValid = !pool.dynamicFeeEnabled || (
      dynamicFeeInfo.filterPeriod > 0
      && dynamicFeeInfo.decayPeriod > dynamicFeeInfo.filterPeriod
      && dynamicFeeInfo.reductionFactor > 0 && dynamicFeeInfo.reductionFactor < 10_000
      && dynamicFeeInfo.dynamicFeeControl > 0 && dynamicFeeInfo.dynamicFeeControl < 100_000
      && BigInt(dynamicFeeInfo.maxVolatilityAccumulator) * BigInt(pool.tickSpacing) <= 0xffff_ffffn
    );
    pool.dynamicFeeInfo = dynamicFeeInfo;
    pool.feeModeValid = pool.feeOn <= 2;
    const sqrtPriceX64 = BigInt(pool.sqrtPriceX64Raw);
    pool.tickStateValid = pool.currentTick >= -443636 && pool.currentTick <= 443636
      && sqrtPriceX64 >= 4_295_048_016n
      && sqrtPriceX64 < 79_226_673_521_066_979_257_578_248_091n;
    pool.basePoolStateValid = BigInt(pool.liquidityRaw) > 0n && pool.tickStateValid
      && pool.swapEnabled && pool.seedIndex === 0 && pool.feeModeValid && pool.dynamicFeeParamsValid;
  } else if (protocolKey === 'pumpSwap') {
    pool.bump = data[spec.bumpOffset];
    pool.index = readU16(data, spec.indexOffset);
    pool.lpMint = readKey(data, spec.lpMintOffset);
    pool.creator = readKey(data, spec.creatorOffset);
    const expectedPool = derivePumpSwapPool(pool.index, pool.creator, pool.mintA, pool.mintB);
    if (expectedPool.address !== address || expectedPool.bump !== pool.bump) {
      throw new Error('pumpswap_pool_pda_mismatch');
    }
    pool.lpSupplyRaw = data.readBigUInt64LE(spec.lpSupplyOffset).toString();
    pool.coinCreator = readKey(data, spec.coinCreatorOffset);
    if (data.length >= spec.virtualQuoteReservesOffset + 16) {
      const low = data.readBigUInt64LE(spec.virtualQuoteReservesOffset);
      const high = data.readBigInt64LE(spec.virtualQuoteReservesOffset + 8);
      pool.virtualQuoteReservesRaw = ((high << 64n) + low).toString();
    } else pool.virtualQuoteReservesRaw = '0';
    pool.creatorFeeBps = data.length >= spec.creatorFeeBpsOffset + 8
      ? data.readBigUInt64LE(spec.creatorFeeBpsOffset).toString() : '0';
    pool.mayhemMode = data[spec.mayhemFlagOffset] === 1;
    pool.cashbackCoin = data[spec.cashbackFlagOffset] === 1;
    pool.holderReward = data.length > spec.holderRewardFlagOffset && data[spec.holderRewardFlagOffset] === 1;
    pool.protocolFeesRaw = data.length >= spec.protocolFeesOffset + 8
      ? data.readBigUInt64LE(spec.protocolFeesOffset).toString() : '0';
    pool.creatorFeesRaw = data.length >= spec.creatorFeesOffset + 8
      ? data.readBigUInt64LE(spec.creatorFeesOffset).toString() : '0';
  }
  return pool;
}

function decodeTokenVault(account) {
  if (!account || ![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(account.owner)) return null;
  const data = Buffer.from(account.data?.[0] || '', 'base64');
  if (data.length < 165 || data[108] !== 1) return null;
  return {
    mint: readKey(data, 0),
    authority: readKey(data, 32),
    amountRaw: data.readBigUInt64LE(64).toString(),
    tokenProgram: account.owner,
  };
}

function decodeTokenMint(account) {
  if (!account || ![SPL_TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID].includes(account.owner)) return null;
  const data = Buffer.from(account.data?.[0] || '', 'base64');
  if (data.length < 82 || data[45] !== 1) return null;
  return { decimals: data[44], supplyRaw: data.readBigUInt64LE(36).toString(), initialized: true, tokenProgram: account.owner };
}


async function rpcCall(fetchImpl, rpcUrl, method, params, timeoutMs) {
  const response = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error('Solana Devnet RPC HTTP ' + response.status);
  const payload = await response.json();
  if (payload?.error) throw new Error('Solana Devnet RPC ' + method + ': ' + String(payload.error.message || 'request failed'));
  return payload.result;
}

export async function scanDevnetPools({
  rpcUrl = process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
  fetchImpl = globalThis.fetch,
  timeoutMs = 12000,
  maxPoolsPerProtocol = 250,
  quoteInputLamports = null,
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetch implementation is required');
  if (typeof rpcUrl !== 'string' || !rpcUrl.startsWith('https://')) throw new Error('A trusted HTTPS Solana Devnet RPC URL is required');

  const genesisHash = await rpcCall(fetchImpl, rpcUrl, 'getGenesisHash', [], timeoutMs);
  if (genesisHash !== SOLANA_DEVNET_GENESIS_HASH) {
    throw new Error('rpc_cluster_mismatch: expected Solana Devnet genesis hash');
  }

  const discovered = [];
  const errors = [];
  for (const [protocolKey, spec] of Object.entries(SOLANA_DEVNET_PROGRAMS)) {
    try {
      const result = await rpcCall(fetchImpl, rpcUrl, 'getProgramAccounts', [spec.programId, {
        commitment: 'confirmed',
        encoding: 'base64',
        withContext: true,
        filters: [
          ...(spec.variableSize ? [] : [{ dataSize: spec.dataSize }]),
          { memcmp: { offset: 0, bytes: encodeBase58(Buffer.from(spec.discriminator)) } },
        ],
      }], timeoutMs);
      const values = Array.isArray(result?.value) ? result.value : [];
      for (const entry of values.slice(0, maxPoolsPerProtocol)) {
        try {
          discovered.push({
            ...decodeDiscoveredPool(protocolKey, entry.pubkey, entry.account?.owner, entry.account?.data?.[0] || ''),
            discoverySlot: Number(result.context?.slot) || null,
          });
        } catch (error) {
          errors.push({ protocol: protocolKey, pool: entry.pubkey || null, reason: String(error?.message || error) });
        }
      }
    } catch (error) {
      errors.push({ protocol: protocolKey, pool: null, reason: String(error?.message || error) });
    }
  }

  const hasPumpSwapPools = discovered.some((pool) => pool.protocol === 'pumpSwap');
  const globalConfigPda = hasPumpSwapPools ? derivePumpSwapGlobalConfig() : null;
  const feeConfigPda = hasPumpSwapPools ? derivePumpSwapFeeConfig() : null;
  const accountKeys = [...new Set([
    ...discovered.flatMap((pool) => [pool.mintA, pool.mintB, pool.vaultA, pool.vaultB,
      ...(pool.protocol === 'pumpSwap' || pool.protocol === 'raydiumClmm' ? [pool.poolAddress] : []),
      ...(pool.protocol === 'raydiumClmm' ? [pool.config] : [])]),
    ...(globalConfigPda ? [globalConfigPda.address] : []),
    ...(feeConfigPda ? [feeConfigPda.address] : []),
  ])];
  const vaultData = new Map();
  const mintData = new Map();
  const rawAccountData = new Map();
  const accountDataSlots = [];
  for (let i = 0; i < accountKeys.length; i += 100) {
    const chunk = accountKeys.slice(i, i + 100);
    try {
      const result = await rpcCall(fetchImpl, rpcUrl, 'getMultipleAccounts', [chunk, { commitment: 'confirmed', encoding: 'base64' }], timeoutMs);
      if (Number.isFinite(Number(result?.context?.slot))) accountDataSlots.push(Number(result.context.slot));
      for (let j = 0; j < chunk.length; j += 1) {
        const account = result?.value?.[j];
        rawAccountData.set(chunk[j], account || null);
        vaultData.set(chunk[j], decodeTokenVault(account));
        mintData.set(chunk[j], decodeTokenMint(account));
      }
    } catch (error) {
      errors.push({ protocol: 'token_vaults', pool: null, reason: String(error?.message || error) });
    }
  }

  const pools = [];
  for (const discoveredPool of discovered) {
    let pool = discoveredPool;
    if (pool.protocol === 'raydiumClmm') {
      const poolAccount = rawAccountData.get(pool.poolAddress);
      try {
        if (!poolAccount || poolAccount.owner !== SOLANA_DEVNET_PROGRAMS.raydiumClmm.programId) {
          throw new Error('raydium_clmm_pool_missing_from_snapshot');
        }
        const freshPool = decodeDiscoveredPool(pool.protocol, pool.poolAddress, pool.programId,
          Buffer.from(poolAccount.data?.[0] || '', 'base64'));
        if (freshPool.mintA !== pool.mintA || freshPool.mintB !== pool.mintB
          || freshPool.vaultA !== pool.vaultA || freshPool.vaultB !== pool.vaultB
          || freshPool.config !== pool.config || freshPool.tickSpacing !== pool.tickSpacing) {
          throw new Error('raydium_clmm_pool_identity_changed_during_snapshot');
        }
        pool = { ...pool, ...freshPool };
      } catch (error) {
        errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: String(error?.message || error) });
        continue;
      }
    }
    if (pool.protocol === 'pumpSwap') {
      const poolAccount = rawAccountData.get(pool.poolAddress);
      if (!poolAccount || poolAccount.owner !== PUMP_SWAP_PROGRAM_ID) {
        errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: 'pumpswap_pool_missing_from_snapshot' });
        continue;
      }
      try {
        const freshPool = decodeDiscoveredPool(pool.protocol, pool.poolAddress, pool.programId,
          Buffer.from(poolAccount.data?.[0] || '', 'base64'));
        if (freshPool.mintA !== pool.mintA || freshPool.mintB !== pool.mintB
          || freshPool.vaultA !== pool.vaultA || freshPool.vaultB !== pool.vaultB) {
          throw new Error('pumpswap_pool_state_changed_during_snapshot');
        }
        pool = { ...pool, ...freshPool };
      } catch (error) {
        errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: String(error?.message || error) });
        continue;
      }
    }
    const a = vaultData.get(pool.vaultA);
    const b = vaultData.get(pool.vaultB);
    const mintA = mintData.get(pool.mintA);
    const mintB = mintData.get(pool.mintB);
    if (!a || !b || !mintA || !mintB || a.mint !== pool.mintA || b.mint !== pool.mintB
      || a.tokenProgram !== mintA.tokenProgram || b.tokenProgram !== mintB.tokenProgram
      || BigInt(a.amountRaw) <= 0n || BigInt(b.amountRaw) <= 0n) {
      errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: 'vault_owner_mint_or_balance_validation_failed' });
      continue;
    }
    const poolAuthorityApplies = pool.protocol === 'pumpSwap' || pool.protocol === 'meteoraDlmm';
    const vaultAuthorityValidated = poolAuthorityApplies
      && a.authority === pool.poolAddress && b.authority === pool.poolAddress;
    if (pool.protocol === 'pumpSwap' && !vaultAuthorityValidated) {
      errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: 'pumpswap_vault_authority_mismatch' });
      continue;
    }
    if (pool.protocol === 'meteoraDlmm' && !vaultAuthorityValidated) {
      // Keep the pool visible for diagnostics, but do not route through it.
      // This runtime check supplies the missing evidence for the on-chain
      // token::authority = lb_pair constraint.
      errors.push({ protocol: pool.protocol, pool: pool.poolAddress, reason: 'meteora_reserve_authority_mismatch' });
    }
    let raydiumClmmConfig = null;
    let raydiumClmmConfigError = null;
    if (pool.protocol === 'raydiumClmm') {
      const configAccount = rawAccountData.get(pool.config);
      try {
        if (!configAccount) throw new Error('raydium_clmm_config_missing');
        raydiumClmmConfig = decodeRaydiumClmmAmmConfig(configAccount.owner,
          Buffer.from(configAccount.data?.[0] || '', 'base64'), pool.config);
        if (raydiumClmmConfig.tickSpacing !== pool.tickSpacing) {
          throw new Error('raydium_clmm_config_tick_spacing_mismatch');
        }
      } catch (error) {
        raydiumClmmConfigError = String(error?.message || error);
      }
      if (raydiumClmmConfigError) {
        errors.push({ protocol: 'raydiumClmm_config', pool: pool.poolAddress, reason: raydiumClmmConfigError });
      }
    }
    pools.push({
      ...pool,
      ...(pool.protocol === 'raydiumClmm' ? {
        raydiumClmmConfig,
        raydiumClmmConfigValidated: Boolean(raydiumClmmConfig && !raydiumClmmConfigError),
        raydiumClmmConfigError,
        raydiumClmmQuoteEligible: false,
        raydiumClmmQuoteBlocker: 'read_only_quote_worker_connected_no_real_devnet_simulation_or_dynamic_fee_support',
      } : {}),
      reserveA: a.amountRaw,
      reserveB: b.amountRaw,
      decimalsA: mintA.decimals,
      decimalsB: mintB.decimals,
      mintASupplyRaw: mintA.supplyRaw,
      mintBSupplyRaw: mintB.supplyRaw,
      tokenProgramA: mintA.tokenProgram,
      tokenProgramB: mintB.tokenProgram,
      executionTokenStandardSupported: mintA.tokenProgram === SPL_TOKEN_PROGRAM_ID && mintB.tokenProgram === SPL_TOKEN_PROGRAM_ID,
      vaultsValidated: true,
      vaultAuthorityA: a.authority,
      vaultAuthorityB: b.authority,
      vaultAuthorityValidated,
      mintsValidated: true,
      status: 'pool_vault_mint_balance_validated',
    });
  }

  const routeCandidates = discoverSolanaRoundTripCandidates(pools, WRAPPED_SOL_MINT);
  const accountDataSnapshotConsistent = accountDataSlots.length > 0
    && new Set(accountDataSlots).size === 1;
  const accountDataSlot = accountDataSlots.length ? accountDataSlots[0] : null;
  let pumpSwapGlobalConfig = null;
  let pumpFeeConfig = null;
  let pumpSwapConfigError = null;
  if (hasPumpSwapPools) {
    try {
      const globalAccount = rawAccountData.get(globalConfigPda.address);
      const feeAccount = rawAccountData.get(feeConfigPda.address);
      if (!globalAccount || globalAccount.owner !== PUMP_SWAP_PROGRAM_ID) {
        throw new Error('pumpswap_global_config_missing_or_wrong_owner');
      }
      if (!feeAccount || feeAccount.owner !== PUMP_FEES_PROGRAM_ID) {
        throw new Error('pump_fee_config_missing_or_wrong_owner');
      }
      pumpSwapGlobalConfig = decodePumpSwapGlobalConfig(Buffer.from(globalAccount.data[0], 'base64'));
      pumpFeeConfig = decodePumpFeeConfig(Buffer.from(feeAccount.data[0], 'base64'));
    } catch (error) {
      pumpSwapConfigError = String(error?.message || error);
      errors.push({ protocol: 'pumpSwap', pool: null, reason: pumpSwapConfigError });
    }
  }
  const quoteSizes = Array.isArray(quoteInputLamports)
    ? quoteInputLamports
    : (quoteInputLamports === null || quoteInputLamports === undefined || quoteInputLamports === ''
      ? [] : String(quoteInputLamports).split(',').map((value) => value.trim()).filter(Boolean));
  const pumpSwapQuotes = [];
  if (pumpSwapGlobalConfig && pumpFeeConfig && quoteSizes.length && accountDataSnapshotConsistent) {
    const poolsByAddress = new Map(pools.map((pool) => [pool.poolAddress, pool]));
    for (const route of routeCandidates) {
      const buyPool = poolsByAddress.get(route.legA.poolAddress);
      const sellPool = poolsByAddress.get(route.legB.poolAddress);
      if (!buyPool || !sellPool || buyPool.protocol !== 'pumpSwap' || sellPool.protocol !== 'pumpSwap') continue;
      for (const amountInLamports of quoteSizes) {
        try {
          pumpSwapQuotes.push({
            routeId: route.id,
            buyPool: buyPool.poolAddress,
            sellPool: sellPool.poolAddress,
            quote: quotePumpSwapRoundTrip({
              buyPool, sellPool, amountInLamports,
              globalConfig: pumpSwapGlobalConfig, feeConfig: pumpFeeConfig,
            }),
          });
        } catch (error) {
          errors.push({ protocol: 'pumpSwap_quote', pool: route.id, reason: String(error?.message || error) });
        }
      }
    }
  }
  return {
    chain: 'solana',
    network: 'devnet',
    source: 'solana_rpc_getProgramAccounts',
    discoveredAt: new Date().toISOString(),
    accountDataSnapshotConsistent,
    accountDataSlot,
    pools,
    errors: errors.slice(0, 100),
    protocolStatus: Object.fromEntries(Object.entries(SOLANA_DEVNET_PROGRAMS).map(([key, spec]) => [key, {
      programId: spec.programId,
      poolsFound: discovered.filter((pool) => pool.protocol === key).length,
      poolsValidated: pools.filter((pool) => pool.protocol === key).length,
    }])),
    deferredProtocols: SOLANA_DEVNET_DEFERRED_PROTOCOLS,
    routeCandidates,
    candidateRouteCount: routeCandidates.length,
    pumpSwapQuotes,
    pumpSwapQuoteStatus: {
      globalConfigAvailable: Boolean(pumpSwapGlobalConfig),
      feeConfigAvailable: Boolean(pumpFeeConfig),
      quoteInputConfigured: quoteSizes.length > 0,
      quoteCount: pumpSwapQuotes.length,
      snapshotConsistent: accountDataSnapshotConsistent,
      accountDataSlot,
      error: pumpSwapConfigError || (hasPumpSwapPools && !accountDataSnapshotConsistent ? 'pump_snapshot_slot_mismatch' : null),
    },
    executableRoutes: [],
    executableRouteCount: 0,
  };
}


/**
 * Builds a conservative SOL -> one SPL mint -> SOL candidate graph from
 * identity-validated Devnet pools. This is discovery only: it does not quote
 * or mark a route executable. Venue-specific authority checks are applied
 * only where implemented and are not a substitute for CPI account validation.
 */
export function discoverSolanaRoundTripCandidates(pools, wrappedSolMint = WRAPPED_SOL_MINT, limit = 250) {
  if (!Array.isArray(pools) || !validKey(wrappedSolMint)) return [];
  const eligible = pools.filter((pool) => pool
    && pool.chain === 'solana' && pool.network === 'devnet'
    && pool.status === 'pool_vault_mint_balance_validated'
    && pool.vaultsValidated === true && pool.mintsValidated === true
    && (pool.protocol !== 'pumpSwap' || pool.vaultAuthorityValidated === true)
    && (pool.protocol !== 'meteoraDlmm' || pool.vaultAuthorityValidated === true)
    && (pool.protocol !== 'raydiumClmm'
      || (pool.basePoolStateValid === true && pool.raydiumClmmConfigValidated === true))
    && pool.mintA && pool.mintB && pool.mintA !== pool.mintB
    && pool.poolAddress && pool.programId
    && nonZeroRaw(pool.reserveA) && nonZeroRaw(pool.reserveB)
    && Number.isInteger(pool.decimalsA) && Number.isInteger(pool.decimalsB));
  const solPools = eligible.filter((pool) => pool.mintA === wrappedSolMint || pool.mintB === wrappedSolMint);
  const candidates = [];
  const seen = new Set();
  for (const buyPool of solPools) {
    const mintIntermediate = buyPool.mintA === wrappedSolMint ? buyPool.mintB : buyPool.mintA;
    if (mintIntermediate === wrappedSolMint) continue;
    for (const sellPool of solPools) {
      if (sellPool.poolAddress === buyPool.poolAddress) continue;
      const sellIntermediate = sellPool.mintA === wrappedSolMint ? sellPool.mintB : sellPool.mintA;
      if (sellIntermediate !== mintIntermediate) continue;
      const key = [buyPool.poolAddress, sellPool.poolAddress, mintIntermediate].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      const buyIsA = buyPool.mintA === wrappedSolMint;
      const sellIsA = sellPool.mintA === mintIntermediate;
      const buyReserves = directionalPoolReserves(
        buyPool,
        wrappedSolMint,
        mintIntermediate,
        buyIsA ? buyPool.reserveA : buyPool.reserveB,
        buyIsA ? buyPool.reserveB : buyPool.reserveA,
      );
      const sellReserves = directionalPoolReserves(
        sellPool,
        mintIntermediate,
        wrappedSolMint,
        sellIsA ? sellPool.reserveA : sellPool.reserveB,
        sellIsA ? sellPool.reserveB : sellPool.reserveA,
      );
      if (!buyReserves || !sellReserves) continue;
      candidates.push({
        id: key,
        chain: 'solana',
        network: 'devnet',
        pair: 'SOL/' + mintIntermediate,
        mintIn: wrappedSolMint,
        mintIntermediate,
        mintOut: wrappedSolMint,
        legA: {
          poolAddress: buyPool.poolAddress,
          programId: buyPool.programId,
          protocol: buyPool.protocol,
          venue: buyPool.venue,
          mintA: buyPool.mintA,
          mintB: buyPool.mintB,
          creator: buyPool.creator,
          index: buyPool.index,
          vaultA: buyPool.vaultA,
          vaultB: buyPool.vaultB,
          mintIn: wrappedSolMint,
          mintOut: mintIntermediate,
          reserveInRaw: buyReserves.reserveInRaw,
          reserveOutRaw: buyReserves.reserveOutRaw,
          effectiveReserveInRaw: buyReserves.effectiveReserveInRaw,
          effectiveReserveOutRaw: buyReserves.effectiveReserveOutRaw,
          virtualQuoteReservesRaw: buyReserves.virtualQuoteReservesRaw,
          decimalsIn: buyIsA ? buyPool.decimalsA : buyPool.decimalsB,
          decimalsOut: buyIsA ? buyPool.decimalsB : buyPool.decimalsA,
        },
        legB: {
          poolAddress: sellPool.poolAddress,
          programId: sellPool.programId,
          protocol: sellPool.protocol,
          venue: sellPool.venue,
          mintA: sellPool.mintA,
          mintB: sellPool.mintB,
          creator: sellPool.creator,
          index: sellPool.index,
          vaultA: sellPool.vaultA,
          vaultB: sellPool.vaultB,
          mintIn: mintIntermediate,
          mintOut: wrappedSolMint,
          reserveInRaw: sellReserves.reserveInRaw,
          reserveOutRaw: sellReserves.reserveOutRaw,
          effectiveReserveInRaw: sellReserves.effectiveReserveInRaw,
          effectiveReserveOutRaw: sellReserves.effectiveReserveOutRaw,
          virtualQuoteReservesRaw: sellReserves.virtualQuoteReservesRaw,
          decimalsIn: sellIsA ? sellPool.decimalsA : sellPool.decimalsB,
          decimalsOut: sellIsA ? sellPool.decimalsB : sellPool.decimalsA,
        },
        executable: false,
        atomicRoute: false,
        status: 'candidate_quote_adapter_required',
        reason: 'Protocol-specific amount quotes, complete venue-specific authority validation, remaining-account derivation and atomic Devnet simulation are not verified.',
      });
      if (candidates.length >= Math.max(1, Math.min(1000, Math.floor(limit) || 250))) return candidates;
    }
  }
  return candidates;
}

function nonZeroRaw(value) {
  try { return BigInt(value) > 0n; } catch { return false; }
}


function directionalPoolReserves(pool, mintIn, mintOut, reserveInRaw, reserveOutRaw) {
  try {
    const virtualQuote = BigInt(pool.virtualQuoteReservesRaw || '0');
    const effectiveIn = BigInt(reserveInRaw) + (pool.mintB === mintIn ? virtualQuote : 0n);
    const effectiveOut = BigInt(reserveOutRaw) + (pool.mintB === mintOut ? virtualQuote : 0n);
    if (effectiveIn <= 0n || effectiveOut <= 0n) return null;
    return {
      reserveInRaw: BigInt(reserveInRaw).toString(),
      reserveOutRaw: BigInt(reserveOutRaw).toString(),
      effectiveReserveInRaw: effectiveIn.toString(),
      effectiveReserveOutRaw: effectiveOut.toString(),
      virtualQuoteReservesRaw: virtualQuote.toString(),
    };
  } catch {
    return null;
  }
}
