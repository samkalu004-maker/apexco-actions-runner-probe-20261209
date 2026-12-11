import { createHash } from 'node:crypto';
import {
  derivePumpSwapFeeConfig,
  derivePumpSwapGlobalConfig,
  derivePumpSwapPool,
  PUMP_FEES_PROGRAM_ID,
  PUMP_SWAP_PROGRAM_ID,
} from './solana-pda.js';
import {
  decodePumpFeeConfig,
  decodePumpSwapGlobalConfig,
} from './pump-swap-quote.js';
import {
  decodeDiscoveredPool,
  SOLANA_DEVNET_GENESIS_HASH,
  SPL_TOKEN_PROGRAM_ID,
  WRAPPED_SOL_MINT,
} from './solana-pool-discovery.js';

const U64_MAX = (1n << 64n) - 1n;
const USER_VOLUME_DISCRIMINATOR = Buffer.from([86, 255, 112, 14, 102, 53, 154, 250]);
const DEFAULT_ANCHOR_PLACEHOLDER = 'Fg6PaFpoGXkYsidMpWxTWqkZQ5f8m2Z3u7b7wV4hQk9';

const u64 = (value, name) => {
  let n;
  try { n = BigInt(value); } catch { throw new Error('invalid_' + name); }
  if (n <= 0n || n > U64_MAX) throw new Error('invalid_' + name);
  return n;
};
const anchorDiscriminator = (name) => createHash('sha256').update('global:' + name).digest().subarray(0, 8);

export function encodeGuardedPumpSwapRoundTripData({
  amountInLamports,
  minimumIntermediateOut,
  minimumReturn,
  minimumNetProfitLamports,
  networkFeeBudgetLamports,
  priorityFeeBudgetLamports = 0,
  jitoTipBudgetLamports = 0,
}) {
  const values = [
    u64(amountInLamports, 'amount_in'),
    u64(minimumIntermediateOut, 'minimum_intermediate_out'),
    u64(minimumReturn, 'minimum_return'),
    u64(minimumNetProfitLamports, 'minimum_net_profit'),
    BigInt(networkFeeBudgetLamports),
    BigInt(priorityFeeBudgetLamports),
    BigInt(jitoTipBudgetLamports),
  ];
  if (values.slice(4).some((value) => value < 0n || value > U64_MAX)) {
    throw new Error('invalid_cost_budget');
  }
  const data = Buffer.alloc(8 + values.length * 8);
  anchorDiscriminator('guarded_pumpswap_round_trip').copy(data, 0);
  values.forEach((value, index) => data.writeBigUInt64LE(value, 8 + index * 8));
  return data;
}

/**
 * Builds one unsigned legacy transaction containing the APEXCO guard instruction
 * and optional compute-budget instructions. It never signs or submits the transaction.
 */
export async function buildUnsignedPumpSwapRoundTrip({
  connection,
  payerPublicKey,
  guardProgramId,
  route,
  amountInLamports,
  minimumIntermediateOut,
  minimumReturn,
  minimumNetProfitLamports,
  networkFeeBudgetLamports = 10_000,
  priorityFeeBudgetLamports = 0,
  computeUnitLimit = 1_200_000,
  computeUnitPriceMicroLamports = 0,
  jitoTipBudgetLamports = 0,
}) {
  const { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, TransactionInstruction } =
    await import('@solana/web3.js');
  const { ASSOCIATED_TOKEN_PROGRAM_ID, createSyncNativeInstruction, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } =
    await import('@solana/spl-token');
  const key = (value) => new PublicKey(value);
  const readKey = (data, offset) => new PublicKey(data.subarray(offset, offset + 32));
  const assertOwned = (info, owner, label) => {
    if (!info || !info.owner.equals(owner)) throw new Error(label + '_missing_or_wrong_owner');
  };
  const tokenAccountState = (info, expectedMint, expectedAuthority, label, requireNative = false) => {
    assertOwned(info, TOKEN_PROGRAM_ID, label + '_token_program');
    if (info.data.length < 165 || !readKey(info.data, 0).equals(expectedMint)
      || !readKey(info.data, 32).equals(expectedAuthority) || info.data[108] !== 1
      || (requireNative && info.data.readUInt32LE(109) !== 1)) {
      throw new Error(label + '_mint_authority_state_or_native_flag_invalid');
    }
  };
  const mintState = (info, label) => {
    assertOwned(info, TOKEN_PROGRAM_ID, label + '_classic_spl_only');
    if (info.data.length < 82 || info.data[45] !== 1) throw new Error(label + '_mint_uninitialized');
  };

  if (!connection || typeof connection.getGenesisHash !== 'function') throw new Error('solana_connection_required');
  if (!payerPublicKey) throw new Error('public_wallet_address_required');
  if (!guardProgramId || String(guardProgramId) === DEFAULT_ANCHOR_PLACEHOLDER) {
    throw new Error('deployed_apexco_devnet_program_id_required');
  }
  const guardProgram = key(guardProgramId);
  const payer = key(payerPublicKey);
  if (!route || route.chain !== 'solana' || route.network !== 'devnet'
    || !route.legA || !route.legB || route.mintIn !== WRAPPED_SOL_MINT
    || route.mintOut !== WRAPPED_SOL_MINT || !route.mintIntermediate) {
    throw new Error('invalid_solana_devnet_round_trip');
  }
  for (const leg of [route.legA, route.legB]) {
    if (leg.protocol !== 'pumpSwap' || leg.programId !== PUMP_SWAP_PROGRAM_ID
      || leg.mintA !== route.mintIntermediate || leg.mintB !== WRAPPED_SOL_MINT
      || !leg.poolAddress || !leg.vaultA || !leg.vaultB
      || !leg.creator || !Number.isInteger(leg.index)) {
      throw new Error('route_is_not_a_verified_pumpswap_sol_pair');
    }
  }
  if (route.legA.poolAddress === route.legB.poolAddress) throw new Error('same_pool_not_allowed');
  if (route.legA.mintIn !== WRAPPED_SOL_MINT || route.legA.mintOut !== route.mintIntermediate
    || route.legB.mintIn !== route.mintIntermediate || route.legB.mintOut !== WRAPPED_SOL_MINT) {
    throw new Error('invalid_pumpswap_leg_direction');
  }
  const genesisHash = await connection.getGenesisHash();
  if (genesisHash !== SOLANA_DEVNET_GENESIS_HASH) throw new Error('connection_is_not_solana_devnet');

  const wsolMint = key(WRAPPED_SOL_MINT);
  const intermediateMint = key(route.mintIntermediate);
  const pumpProgram = key(PUMP_SWAP_PROGRAM_ID);
  const feesProgram = key(PUMP_FEES_PROGRAM_ID);
  const tokenProgram = TOKEN_PROGRAM_ID;
  if (tokenProgram.toBase58() !== SPL_TOKEN_PROGRAM_ID) throw new Error('classic_spl_token_program_mismatch');
  const globalConfig = key(derivePumpSwapGlobalConfig().address);
  const feeConfig = key(derivePumpSwapFeeConfig().address);
  const userVolume = PublicKey.findProgramAddressSync(
    [Buffer.from('user_volume_accumulator'), payer.toBuffer()], pumpProgram,
  )[0];
  const wsolAta = getAssociatedTokenAddressSync(wsolMint, payer, false, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID);
  const intermediateAta = getAssociatedTokenAddressSync(intermediateMint, payer, false, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID);

  const [globalInfo, feeInfo, volumeInfo] = await connection.getMultipleAccountsInfo(
    [globalConfig, feeConfig, userVolume], 'confirmed',
  );
  assertOwned(globalInfo, pumpProgram, 'pumpswap_global_config');
  assertOwned(feeInfo, feesProgram, 'pump_fee_config');
  assertOwned(volumeInfo, pumpProgram, 'pumpswap_user_volume_accumulator');
  const global = decodePumpSwapGlobalConfig(globalInfo.data);
  decodePumpFeeConfig(feeInfo.data);
  if (volumeInfo.data.length < 82 || !volumeInfo.data.subarray(0, 8).equals(USER_VOLUME_DISCRIMINATOR)
    || !readKey(volumeInfo.data, 8).equals(payer)) {
    throw new Error('pumpswap_user_volume_accumulator_invalid');
  }

  const buybackCandidates = global.buybackFeeRecipients
    .filter((recipient) => recipient !== '11111111111111111111111111111111')
    .map((recipient) => ({
      recipient: key(recipient),
      ata: getAssociatedTokenAddressSync(wsolMint, key(recipient), false, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID),
    }));
  if (!buybackCandidates.length) throw new Error('pumpswap_buyback_recipients_missing');
  const buybackInfos = await connection.getMultipleAccountsInfo(
    buybackCandidates.map((candidate) => candidate.ata), 'confirmed',
  );
  let buybackFeeRecipient = null;
  for (let i = 0; i < buybackCandidates.length; i += 1) {
    const info = buybackInfos[i];
    if (!info || !info.owner.equals(tokenProgram) || info.data.length < 165) continue;
    if (readKey(info.data, 0).equals(wsolMint) && readKey(info.data, 32).equals(buybackCandidates[i].recipient)
      && info.data[108] === 1) {
      buybackFeeRecipient = buybackCandidates[i].ata;
      break;
    }
  }
  if (!buybackFeeRecipient) throw new Error('pumpswap_buyback_fee_recipient_ata_missing');

  const poolA = key(route.legA.poolAddress);
  const poolB = key(route.legB.poolAddress);
  const vaultA = key(route.legA.vaultA);
  const quoteVaultA = key(route.legA.vaultB);
  const vaultB = key(route.legB.vaultA);
  const quoteVaultB = key(route.legB.vaultB);
  const expectedPoolA = derivePumpSwapPool(route.legA.index, route.legA.creator, route.mintIntermediate, WRAPPED_SOL_MINT);
  const expectedPoolB = derivePumpSwapPool(route.legB.index, route.legB.creator, route.mintIntermediate, WRAPPED_SOL_MINT);
  if (expectedPoolA.address !== poolA.toBase58() || expectedPoolB.address !== poolB.toBase58()) {
    throw new Error('pumpswap_pool_pda_mismatch');
  }

  const accountKeys = [
    poolA, vaultA, quoteVaultA, poolB, vaultB, quoteVaultB,
    wsolMint, intermediateMint, wsolAta, intermediateAta,
  ];
  const accountInfos = await connection.getMultipleAccountsInfo(accountKeys, 'confirmed');
  const [poolAInfo, vaultAInfo, quoteVaultAInfo, poolBInfo, vaultBInfo, quoteVaultBInfo,
    wsolMintInfo, intermediateMintInfo, wsolAtaInfo, intermediateAtaInfo] = accountInfos;
  assertOwned(poolAInfo, pumpProgram, 'pumpswap_pool_a');
  assertOwned(poolBInfo, pumpProgram, 'pumpswap_pool_b');
  if (poolAInfo.data.length < 287 || poolBInfo.data.length < 287) {
    throw new Error('pumpswap_legacy_pool_layout_not_supported_for_v2_execution');
  }
  const decodedA = decodeDiscoveredPool('pumpSwap', poolA.toBase58(), poolAInfo.owner.toBase58(), poolAInfo.data);
  const decodedB = decodeDiscoveredPool('pumpSwap', poolB.toBase58(), poolBInfo.owner.toBase58(), poolBInfo.data);
  if (decodedA.mintA !== route.mintIntermediate || decodedA.mintB !== WRAPPED_SOL_MINT
    || decodedB.mintA !== route.mintIntermediate || decodedB.mintB !== WRAPPED_SOL_MINT
    || decodedA.vaultA !== vaultA.toBase58() || decodedA.vaultB !== quoteVaultA.toBase58()
    || decodedB.vaultA !== vaultB.toBase58() || decodedB.vaultB !== quoteVaultB.toBase58()) {
    throw new Error('pumpswap_pool_mint_or_vault_link_mismatch');
  }
  tokenAccountState(vaultAInfo, intermediateMint, poolA, 'pool_a_base_vault');
  tokenAccountState(quoteVaultAInfo, wsolMint, poolA, 'pool_a_quote_vault');
  tokenAccountState(vaultBInfo, intermediateMint, poolB, 'pool_b_base_vault');
  tokenAccountState(quoteVaultBInfo, wsolMint, poolB, 'pool_b_quote_vault');
  mintState(wsolMintInfo, 'wsol');
  mintState(intermediateMintInfo, 'intermediate');
  tokenAccountState(wsolAtaInfo, wsolMint, payer, 'user_wsol_ata', true);
  tokenAccountState(intermediateAtaInfo, intermediateMint, payer, 'user_intermediate_ata');

  const amountIn = u64(amountInLamports, 'amount_in');
  if (amountIn > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('amount_in_exceeds_safe_system_transfer_range');
  const minIntermediate = u64(minimumIntermediateOut, 'minimum_intermediate_out');
  const minReturn = u64(minimumReturn, 'minimum_return');
  const minProfit = u64(minimumNetProfitLamports, 'minimum_net_profit');
  const networkBudget = BigInt(networkFeeBudgetLamports);
  const priorityBudget = BigInt(priorityFeeBudgetLamports);
  const jitoBudget = BigInt(jitoTipBudgetLamports);
  if ([networkBudget, priorityBudget, jitoBudget].some((value) => value < 0n || value > U64_MAX)) {
    throw new Error('invalid_cost_budget');
  }
  if (jitoBudget !== 0n) throw new Error('jito_tip_route_not_implemented');
  if (!Number.isInteger(computeUnitLimit) || computeUnitLimit < 200_000 || computeUnitLimit > 1_400_000) {
    throw new Error('invalid_compute_unit_limit');
  }
  const microLamports = BigInt(computeUnitPriceMicroLamports);
  if (microLamports < 0n || microLamports > U64_MAX) throw new Error('invalid_compute_unit_price');
  const estimatedPriorityFee = BigInt(Math.ceil(computeUnitLimit * Number(microLamports) / 1_000_000));
  if (estimatedPriorityFee > priorityBudget) throw new Error('priority_fee_budget_below_compute_price');

  const instructionData = encodeGuardedPumpSwapRoundTripData({
    amountInLamports: amountIn,
    minimumIntermediateOut: minIntermediate,
    minimumReturn: minReturn,
    minimumNetProfitLamports: minProfit,
    networkFeeBudgetLamports: networkBudget,
    priorityFeeBudgetLamports: priorityBudget,
    jitoTipBudgetLamports: jitoBudget,
  });
  const keys = [
    { pubkey: payer, isSigner: true, isWritable: true },
    { pubkey: wsolAta, isSigner: false, isWritable: true },
    { pubkey: intermediateAta, isSigner: false, isWritable: true },
    { pubkey: wsolMint, isSigner: false, isWritable: false },
    { pubkey: intermediateMint, isSigner: false, isWritable: false },
    { pubkey: tokenProgram, isSigner: false, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: globalConfig, isSigner: false, isWritable: true },
    { pubkey: userVolume, isSigner: false, isWritable: true },
    { pubkey: feeConfig, isSigner: false, isWritable: false },
    { pubkey: buybackFeeRecipient, isSigner: false, isWritable: true },
    { pubkey: PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], pumpProgram)[0], isSigner: false, isWritable: false },
    { pubkey: pumpProgram, isSigner: false, isWritable: false },
    { pubkey: poolA, isSigner: false, isWritable: true },
    { pubkey: vaultA, isSigner: false, isWritable: true },
    { pubkey: quoteVaultA, isSigner: false, isWritable: true },
    { pubkey: poolB, isSigner: false, isWritable: true },
    { pubkey: vaultB, isSigner: false, isWritable: true },
    { pubkey: quoteVaultB, isSigner: false, isWritable: true },
  ];
  const transaction = new Transaction();
  transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }));
  if (microLamports > 0n) transaction.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports }));
  // Wrap exactly the requested native SOL input into the existing WSOL ATA.
  // The guard measures its WSOL baseline only after SyncNative has run.
  transaction.add(SystemProgram.transfer({ fromPubkey: payer, toPubkey: wsolAta, lamports: Number(amountIn) }));
  transaction.add(createSyncNativeInstruction(wsolAta, tokenProgram));
  transaction.add(new TransactionInstruction({ programId: guardProgram, keys, data: instructionData }));
  const latest = await connection.getLatestBlockhash('confirmed');
  transaction.feePayer = payer;
  transaction.recentBlockhash = latest.blockhash;
  const serialized = transaction.serialize({ requireAllSignatures: false, verifySignatures: false });
  const compiledMessage = transaction.compileMessage();
  const messageBytes = compiledMessage.serialize();
  const topLevelProgramIds = compiledMessage.instructions.map((instruction) =>
    compiledMessage.accountKeys[instruction.programIdIndex].toBase58());
  const topLevelInstructions = transaction.instructions.map((instruction) => ({
    programId: instruction.programId.toBase58(),
    accounts: instruction.keys.map((account) => account.pubkey.toBase58()),
    dataBase64: instruction.data.toString('base64'),
  }));

  return {
    transactionBase64: Buffer.from(serialized).toString('base64'),
    messageBytes: Buffer.from(messageBytes),
    lastValidBlockHeight: latest.lastValidBlockHeight,
    guardProgramId: guardProgram.toBase58(),
    pumpSwapProgramId: pumpProgram.toBase58(),
    topLevelProgramIds,
    topLevelInstructions,
    poolA: poolA.toBase58(),
    poolB: poolB.toBase58(),
    route: {
      ...route,
      chain: 'solana',
      network: 'devnet',
      walletAddress: payer.toBase58(),
      wsolTokenAccount: wsolAta.toBase58(),
      intermediateTokenAccount: intermediateAta.toBase58(),
      amountInLamports: amountIn.toString(),
      minimumNetProfitLamports: minProfit.toString(),
    },
    signed: false,
    submitted: false,
  };
}
