import { createHash } from 'node:crypto';
import {
  SOLANA_DEVNET_GENESIS_HASH,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  WRAPPED_SOL_MINT,
} from './solana-pool-discovery.js';

export const RAYDIUM_CLMM_DEVNET_PROGRAM_ID = 'DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH';
export const RAYDIUM_CLMM_SWAP_V2_DISCRIMINATOR = Buffer.from([43, 4, 237, 11, 26, 201, 30, 98]);
export const RAYDIUM_CLMM_TICK_ARRAY_DISCRIMINATOR = Buffer.from([192, 155, 85, 205, 49, 249, 129, 42]);
export const RAYDIUM_CLMM_BITMAP_DISCRIMINATOR = Buffer.from([60, 150, 36, 219, 97, 128, 139, 153]);
export const RAYDIUM_CLMM_MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const TICK_ARRAY_LEN = 10_240;
const BITMAP_LEN = 1_832;
const MAX_TICK_ARRAYS = 7;
const U64_MAX = (1n << 64n) - 1n;
const DEFAULT_ANCHOR_PLACEHOLDER = 'Fg6PaFpoGXkYsidMpWxTWqkZQ5f8m2Z3u7b7wV4hQk9';
const anchorDiscriminator = (name) => createHash('sha256').update('global:' + name).digest().subarray(0, 8);

function asU64(value, label, allowZero = false) {
  let parsed;
  try { parsed = BigInt(value); } catch { throw new Error('invalid_' + label); }
  if (parsed < (allowZero ? 0n : 1n) || parsed > U64_MAX) throw new Error('invalid_' + label);
  return parsed;
}

export function encodeGuardedRaydiumClmmRoundTripData({
  amountInLamports, minimumIntermediateOut, minimumReturn,
  sqrtPriceLimitA = 0n, sqrtPriceLimitB = 0n, firstLegRemainingCount,
  minimumNetProfitLamports, networkFeeBudgetLamports,
  priorityFeeBudgetLamports = 0n, jitoTipBudgetLamports = 0n,
}) {
  const u64s = [
    asU64(amountInLamports, 'amount_in'),
    asU64(minimumIntermediateOut, 'minimum_intermediate_out'),
    asU64(minimumReturn, 'minimum_return'),
    asU64(minimumNetProfitLamports, 'minimum_net_profit'),
    asU64(networkFeeBudgetLamports, 'network_fee_budget', true),
    asU64(priorityFeeBudgetLamports, 'priority_fee_budget', true),
    asU64(jitoTipBudgetLamports, 'jito_tip_budget', true),
  ];
  const limits = [BigInt(sqrtPriceLimitA), BigInt(sqrtPriceLimitB)];
  if (limits.some((v) => v < 0n || v >= (1n << 128n))) throw new Error('invalid_sqrt_price_limit');
  if (!Number.isInteger(firstLegRemainingCount) || firstLegRemainingCount < 1
    || firstLegRemainingCount > MAX_TICK_ARRAYS + 1) throw new Error('invalid_first_leg_remaining_count');
  const data = Buffer.alloc(8 + 3 * 8 + 2 * 16 + 1 + 4 * 8);
  anchorDiscriminator('guarded_raydium_clmm_round_trip').copy(data, 0);
  let offset = 8;
  for (const value of u64s.slice(0, 3)) { data.writeBigUInt64LE(value, offset); offset += 8; }
  for (const value of limits) { data.writeBigUInt64LE(value & U64_MAX, offset); data.writeBigUInt64LE(value >> 64n, offset + 8); offset += 16; }
  data.writeUInt8(firstLegRemainingCount, offset++);
  for (const value of u64s.slice(3)) { data.writeBigUInt64LE(value, offset); offset += 8; }
  return data;
}

function accountKey(account, label) {
  if (!account) throw new Error(label + '_missing');
  return account;
}

function validateTickGroup({ PublicKey, pool, poolAddress, tickArrayStartTicks, includeBitmap, remainingInfos, label }) {
  if (!Array.isArray(tickArrayStartTicks) || tickArrayStartTicks.length < 1
    || tickArrayStartTicks.length > MAX_TICK_ARRAYS) throw new Error(label + '_tick_array_count_invalid');
  const tickSpacing = pool.tickSpacing;
  const ticksPerArray = 60 * tickSpacing;
  const activeStart = Math.floor(pool.currentTick / ticksPerArray) * ticksPerArray;
  const zeroForOne = pool.mintA.equals(new PublicKey(pool.inputMint));
  let previous = null;
  for (const startTick of tickArrayStartTicks) {
    if (!Number.isInteger(startTick) || startTick % ticksPerArray !== 0) throw new Error(label + '_tick_array_start_invalid');
    if (previous === null) {
      if (zeroForOne ? startTick > activeStart : startTick < activeStart) throw new Error(label + '_tick_array_first_direction_invalid');
    } else if (zeroForOne ? startTick >= previous : startTick <= previous) {
      throw new Error(label + '_tick_array_order_invalid');
    }
    const arrayIndex = startTick / ticksPerArray;
    if (!includeBitmap && (arrayIndex < -512 || arrayIndex > 511)) {
      throw new Error(label + '_bitmap_extension_required_for_tick_array_range');
    }
    previous = startTick;
  }
  const tickArrayAddresses = tickArrayStartTicks.map((startTick) => {
    const encoded = Buffer.alloc(4); encoded.writeInt32BE(startTick);
    return PublicKey.findProgramAddressSync(
      [Buffer.from('tick_array'), poolAddress.toBuffer(), encoded],
      new PublicKey(RAYDIUM_CLMM_DEVNET_PROGRAM_ID),
    )[0];
  });
  const bitmapAddress = includeBitmap
    ? PublicKey.findProgramAddressSync(
      [Buffer.from('pool_tick_array_bitmap_extension'), poolAddress.toBuffer()],
      new PublicKey(RAYDIUM_CLMM_DEVNET_PROGRAM_ID),
    )[0]
    : null;
  const expected = [...(bitmapAddress ? [bitmapAddress] : []), ...tickArrayAddresses];
  if (remainingInfos.length !== expected.length) throw new Error(label + '_remaining_account_count_mismatch');
  for (let i = 0; i < expected.length; i += 1) {
    const info = remainingInfos[i];
    if (!info || !info.owner || !info.owner.equals(new PublicKey(RAYDIUM_CLMM_DEVNET_PROGRAM_ID))
      || !info.data || !info.data.length) throw new Error(label + '_remaining_account_owner_or_data_invalid');
    if (!info.address.equals(expected[i])) throw new Error(label + '_remaining_account_pda_mismatch');
    if (bitmapAddress && i === 0) {
      if (info.data.length !== BITMAP_LEN || !info.data.subarray(0, 8).equals(RAYDIUM_CLMM_BITMAP_DISCRIMINATOR)
        || !new PublicKey(info.data.subarray(8, 40)).equals(poolAddress)) throw new Error(label + '_bitmap_extension_invalid');
    } else {
      const tickIndex = i - (bitmapAddress ? 1 : 0);
      if (info.data.length !== TICK_ARRAY_LEN || !info.data.subarray(0, 8).equals(RAYDIUM_CLMM_TICK_ARRAY_DISCRIMINATOR)
        || !new PublicKey(info.data.subarray(8, 40)).equals(poolAddress)
        || info.data.readInt32LE(40) !== tickArrayStartTicks[tickIndex]) throw new Error(label + '_tick_array_invalid');
    }
  }
  return expected;
}

/**
 * Build an unsigned Devnet transaction for the atomic two-pool Raydium CLMM route.
 * Caller supplies ordered tick-array start indexes from a fresh quote for each leg.
 * This function validates all account identities and never signs or submits.
 */
export async function buildUnsignedRaydiumClmmRoundTrip({
  connection, payerPublicKey, guardProgramId, route, amountInLamports,
  minimumIntermediateOut, minimumReturn, minimumNetProfitLamports,
  networkFeeBudgetLamports = 10_000n, priorityFeeBudgetLamports = 0n,
  computeUnitLimit = 1_200_000, computeUnitPriceMicroLamports = 0n,
}) {
  const { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, TransactionInstruction } =
    await import('@solana/web3.js');
  const { createSyncNativeInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } =
    await import('@solana/spl-token');
  if (!connection || typeof connection.getGenesisHash !== 'function') throw new Error('solana_connection_required');
  if (await connection.getGenesisHash('confirmed') !== SOLANA_DEVNET_GENESIS_HASH) throw new Error('rpc_cluster_is_not_solana_devnet');
  if (!payerPublicKey) throw new Error('public_wallet_address_required');
  if (!guardProgramId || String(guardProgramId) === DEFAULT_ANCHOR_PLACEHOLDER) throw new Error('deployed_apexco_devnet_program_id_required');
  if (!route || route.chain !== 'solana' || route.network !== 'devnet'
    || route.mintIn !== WRAPPED_SOL_MINT || route.mintOut !== WRAPPED_SOL_MINT
    || !route.mintIntermediate || !route.legA || !route.legB) throw new Error('invalid_solana_devnet_round_trip');
  const payer = new PublicKey(payerPublicKey);
  const guardProgram = new PublicKey(guardProgramId);
  const clmmProgram = new PublicKey(RAYDIUM_CLMM_DEVNET_PROGRAM_ID);
  const tokenProgram = new PublicKey(SPL_TOKEN_PROGRAM_ID);
  const token2022Program = new PublicKey(TOKEN_2022_PROGRAM_ID);
  const memoProgram = new PublicKey(RAYDIUM_CLMM_MEMO_PROGRAM_ID);
  const wsolMint = new PublicKey(WRAPPED_SOL_MINT);
  const intermediateMint = new PublicKey(route.mintIntermediate);
  if (intermediateMint.equals(wsolMint)) throw new Error('same_base_and_intermediate_mint');
  const legInputs = [
    { leg: route.legA, inputMint: wsolMint, outputMint: intermediateMint, label: 'pool_a' },
    { leg: route.legB, inputMint: intermediateMint, outputMint: wsolMint, label: 'pool_b' },
  ];
  const poolData = [];
  for (const item of legInputs) {
    if (!(item.leg.protocol === 'raydiumClmm' || item.leg.protocol === 'raydium_clmm' || item.leg.venue === 'raydium_clmm') || item.leg.programId !== RAYDIUM_CLMM_DEVNET_PROGRAM_ID) {
      throw new Error(item.label + '_not_raydium_clmm');
    }
    const poolAddress = new PublicKey(accountKey(item.leg.poolAddress, item.label + '_address'));
    const info = await connection.getAccountInfo(poolAddress, 'confirmed');
    if (!info || !info.owner.equals(clmmProgram) || info.data.length !== 1_544
      || !info.data.subarray(0, 8).equals(Buffer.from([247, 237, 227, 245, 215, 195, 222, 70]))) {
      throw new Error(item.label + '_pool_state_invalid');
    }
    const readKey = (offset) => new PublicKey(info.data.subarray(offset, offset + 32));
    const config = readKey(9), mintA = readKey(73), mintB = readKey(105);
    const vaultA = readKey(137), vaultB = readKey(169), observation = readKey(201);
    const spacing = info.data.readUInt16LE(235), currentTick = info.data.readInt32LE(269);
    if (!spacing || (info.data[389] & 0x10) !== 0) throw new Error(item.label + '_pool_not_swappable');
    const [expectedPool, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from('pool'), config.toBuffer(), mintA.toBuffer(), mintB.toBuffer()], clmmProgram,
    );
    if (!expectedPool.equals(poolAddress) || info.data[8] !== bump) throw new Error(item.label + '_pool_pda_or_bump_invalid');
    let inputVault, outputVault;
    if (mintA.equals(item.inputMint) && mintB.equals(item.outputMint)) {
      inputVault = vaultA; outputVault = vaultB;
    } else if (mintB.equals(item.inputMint) && mintA.equals(item.outputMint)) {
      inputVault = vaultB; outputVault = vaultA;
    } else throw new Error(item.label + '_pool_mint_pair_mismatch');
    poolData.push({ ...item, poolAddress, config, observation, mintA, mintB, vaultA, vaultB,
      inputVault, outputVault, baseVault: item.inputMint.equals(wsolMint) ? inputVault : outputVault,
      intermediateVault: item.inputMint.equals(intermediateMint) ? inputVault : outputVault,
      tickSpacing: spacing, currentTick, inputMint: item.inputMint.toBase58() });
  }
  if (poolData[0].poolAddress.equals(poolData[1].poolAddress)) throw new Error('same_clmm_pool');
  const wsolAta = getAssociatedTokenAddressSync(wsolMint, payer, false, tokenProgram);
  const intermediateAta = getAssociatedTokenAddressSync(intermediateMint, payer, false, tokenProgram);
  const groups = [];
  const fetchGroup = async (item) => {
    const ticks = item.leg.tickArrayStartTicks;
    const count = Array.isArray(ticks) ? ticks.length : 0;
    const includeBitmap = item.leg.includeBitmapExtension === true;
    if (item.leg.includeBitmapExtension !== undefined && typeof item.leg.includeBitmapExtension !== 'boolean') {
      throw new Error(item.label + '_bitmap_flag_invalid');
    }
    const addresses = [];
    if (includeBitmap) addresses.push(PublicKey.findProgramAddressSync(
      [Buffer.from('pool_tick_array_bitmap_extension'), item.poolAddress.toBuffer()], clmmProgram,
    )[0]);
    for (const startTick of ticks || []) {
      const encoded = Buffer.alloc(4); encoded.writeInt32BE(startTick);
      addresses.push(PublicKey.findProgramAddressSync(
        [Buffer.from('tick_array'), item.poolAddress.toBuffer(), encoded], clmmProgram,
      )[0]);
    }
    const infos = await connection.getMultipleAccountsInfo(addresses, 'confirmed');
    const remainingInfos = addresses.map((address, index) => ({ address, ...(infos[index] || {}) }));
    const ordered = validateTickGroup({ PublicKey, pool: item, poolAddress: item.poolAddress,
      tickArrayStartTicks: ticks, includeBitmap, remainingInfos, label: item.label });
    return { accounts: ordered, count: ordered.length };
  };
  const [groupA, groupB] = await Promise.all([fetchGroup(poolData[0]), fetchGroup(poolData[1])]);
  groups.push(groupA, groupB);
  const fixedKeys = [
    payer,
    wsolAta, intermediateAta, wsolMint, intermediateMint,
    poolData[0].poolAddress, poolData[0].config, poolData[0].observation,
    poolData[0].baseVault, poolData[0].intermediateVault,
    poolData[1].poolAddress, poolData[1].config, poolData[1].observation,
    poolData[1].baseVault, poolData[1].intermediateVault,
    tokenProgram, token2022Program, memoProgram, clmmProgram,
  ];
  const [fixedInfos, programInfos] = await Promise.all([
    connection.getMultipleAccountsInfo(fixedKeys.slice(1, 15), 'confirmed'),
    connection.getMultipleAccountsInfo([tokenProgram, token2022Program, memoProgram, clmmProgram], 'confirmed'),
  ]);
  const assertOwned = (info, owner, label) => { if (!info || !info.owner.equals(owner)) throw new Error(label + '_owner_invalid'); };
  const validateToken = (info, mint, authority, label, requireNative = false) => {
    assertOwned(info, tokenProgram, label);
    if (info.data.length < 165 || !new PublicKey(info.data.subarray(0, 32)).equals(mint)
      || !new PublicKey(info.data.subarray(32, 64)).equals(authority) || info.data[108] !== 1
      || (requireNative && info.data.readUInt32LE(109) !== 1)) {
      throw new Error(label + '_mint_authority_or_state_invalid');
    }
  };
  const [wsolInfo, intermediateInfo, wsolMintInfo, intermediateMintInfo,
    poolAInfo, poolAConfig, poolAObs, poolAVaultBase, poolAVaultIntermediate,
    poolBInfo, poolBConfig, poolBObs, poolBVaultBase, poolBVaultIntermediate] = fixedInfos;
  validateToken(poolAVaultBase, wsolMint, poolData[0].poolAddress, 'pool_a_wsol_vault');
  validateToken(poolAVaultIntermediate, intermediateMint, poolData[0].poolAddress, 'pool_a_intermediate_vault');
  validateToken(poolBVaultBase, wsolMint, poolData[1].poolAddress, 'pool_b_wsol_vault');
  validateToken(poolBVaultIntermediate, intermediateMint, poolData[1].poolAddress, 'pool_b_intermediate_vault');
  validateToken(wsolInfo, wsolMint, payer, 'user_wsol_ata', true);
  validateToken(intermediateInfo, intermediateMint, payer, 'user_intermediate_ata');
  for (const [mintInfo, label] of [[wsolMintInfo, 'wsol_mint'], [intermediateMintInfo, 'intermediate_mint']]) {
    assertOwned(mintInfo, tokenProgram, label);
    if (mintInfo.data.length < 82 || mintInfo.data[45] !== 1) throw new Error(label + '_uninitialized');
  }
  assertOwned(poolAInfo, clmmProgram, 'pool_a_state');
  assertOwned(poolBInfo, clmmProgram, 'pool_b_state');
  assertOwned(poolAConfig, clmmProgram, 'pool_a_config');
  assertOwned(poolBConfig, clmmProgram, 'pool_b_config');
  assertOwned(poolAObs, clmmProgram, 'pool_a_observation');
  assertOwned(poolBObs, clmmProgram, 'pool_b_observation');
  const [tokenInfo, token2022Info, memoInfo, clmmInfo] = programInfos;
  for (const [programInfo, label] of [[tokenInfo, 'classic_token_program'], [token2022Info, 'token_2022_program'],
    [memoInfo, 'memo_program'], [clmmInfo, 'raydium_clmm_program']]) {
    if (!programInfo || !programInfo.executable) throw new Error(label + '_not_executable');
  }

  const amountIn = asU64(amountInLamports, 'amount_in');
  if (amountIn > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount_in_exceeds_safe_system_transfer_range');
  const minIntermediate = asU64(minimumIntermediateOut, 'minimum_intermediate_out');
  const minReturn = asU64(minimumReturn, 'minimum_return');
  const minProfit = asU64(minimumNetProfitLamports, 'minimum_net_profit');
  const networkBudget = asU64(networkFeeBudgetLamports, 'network_fee_budget', true);
  const priorityBudget = asU64(priorityFeeBudgetLamports, 'priority_fee_budget', true);
  const jitoBudget = asU64(jitoTipBudgetLamports, 'jito_tip_budget', true);
  if (jitoBudget !== 0n) throw new Error('jito_tip_route_not_implemented');
  if (!Number.isInteger(computeUnitLimit) || computeUnitLimit < 200_000 || computeUnitLimit > 1_400_000) throw new Error('invalid_compute_unit_limit');
  const microLamports = asU64(computeUnitPriceMicroLamports, 'compute_unit_price', true);
  if (microLamports > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('compute_unit_price_exceeds_safe_range');
  const priorityNumerator = BigInt(computeUnitLimit) * microLamports;
  const estimatedPriorityFee = (priorityNumerator + 999_999n) / 1_000_000n;
  if (estimatedPriorityFee > priorityBudget) throw new Error('priority_fee_budget_below_compute_price');
  const data = encodeGuardedRaydiumClmmRoundTripData({
    amountInLamports: amountIn, minimumIntermediateOut: minIntermediate, minimumReturn: minReturn,
    minimumNetProfitLamports: minProfit, networkFeeBudgetLamports: networkBudget,
    priorityFeeBudgetLamports: priorityBudget, jitoTipBudgetLamports: jitoBudget,
    firstLegRemainingCount: groupA.count,
    sqrtPriceLimitA: route.legA.sqrtPriceLimitX64 ?? 0n,
    sqrtPriceLimitB: route.legB.sqrtPriceLimitX64 ?? 0n,
  });
  const metas = [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: wsolAta, isSigner: false, isWritable: true },
    { pubkey: intermediateAta, isSigner: false, isWritable: true },
    { pubkey: wsolMint, isSigner: false, isWritable: false },
    { pubkey: intermediateMint, isSigner: false, isWritable: false },
    { pubkey: poolData[0].poolAddress, isSigner: false, isWritable: true },
    { pubkey: poolData[0].config, isSigner: false, isWritable: false },
    { pubkey: poolData[0].observation, isSigner: false, isWritable: true },
    { pubkey: poolData[0].baseVault, isSigner: false, isWritable: true },
    { pubkey: poolData[0].intermediateVault, isSigner: false, isWritable: true },
    { pubkey: poolData[1].poolAddress, isSigner: false, isWritable: true },
    { pubkey: poolData[1].config, isSigner: false, isWritable: false },
    { pubkey: poolData[1].observation, isSigner: false, isWritable: true },
    { pubkey: poolData[1].baseVault, isSigner: false, isWritable: true },
    { pubkey: poolData[1].intermediateVault, isSigner: false, isWritable: true },
    { pubkey: tokenProgram, isSigner: false, isWritable: false },
    { pubkey: token2022Program, isSigner: false, isWritable: false },
    { pubkey: memoProgram, isSigner: false, isWritable: false },
    { pubkey: clmmProgram, isSigner: false, isWritable: false },
  ];
  for (const address of [...groupA.accounts, ...groupB.accounts]) metas.push({ pubkey: address, isSigner: false, isWritable: true });
  const transaction = new Transaction();
  transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }));
  if (microLamports > 0n) transaction.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  transaction.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports: Number(amountIn) }));
  transaction.add(createSyncNativeInstruction(wsolAta, tokenProgram));
  transaction.add(new TransactionInstruction({ programId: guardProgram, keys: metas, data }));
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.feePayer = payer;
  transaction.recentBlockhash = latest.blockhash;
  const serialized = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  const message = transaction.compileMessage();
  const messageBytes = message.serialize();
  const topLevelProgramIds = message.instructions.map((ix) => message.accountKeys[ix.programIdIndex].toBase58());
  const topLevelInstructions = transaction.instructions.map((ix) => ({
    programId: ix.programId.toBase58(), accounts: ix.keys.map((k) => k.pubkey.toBase58()), dataBase64: ix.data.toString('base64'),
  }));
  return {
    transactionBase64: Buffer.from(serialized).toString('base64'),
    messageBytes: Buffer.from(messageBytes), lastValidBlockHeight: latest.lastValidBlockHeight,
    guardProgramId: guardProgram.toBase58(), raydiumClmmProgramId: clmmProgram.toBase58(),
    topLevelProgramIds, topLevelInstructions,
    poolA: poolData[0].poolAddress.toBase58(), poolB: poolData[1].poolAddress.toBase58(),
    route: { ...route, walletAddress: payer.toBase58(), wsolTokenAccount: wsolAta.toBase58(),
      intermediateTokenAccount: intermediateAta.toBase58(), amountInLamports: amountIn.toString(),
      minimumNetProfitLamports: minProfit.toString() },
    signed: false, submitted: false,
  };
}
