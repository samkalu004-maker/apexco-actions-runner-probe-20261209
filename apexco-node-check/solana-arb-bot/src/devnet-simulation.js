import { createHash } from 'node:crypto';
import { decode as decodeBase58, encode as encodeBase58 } from './bs58.js';
import { SOLANA_DEVNET_GENESIS_HASH } from './solana-pool-discovery.js';

export const PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR = Buffer.from([194, 171, 28, 70, 104, 77, 91, 47]);
export const PUMP_SWAP_SELL_V2_DISCRIMINATOR = Buffer.from([93, 246, 130, 60, 231, 233, 64, 178]);
export const PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR = Buffer.from('APXPSIM1');
const RETURN_DATA_LENGTH = 89;
const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';
const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
const SPL_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const GUARD_ROUTE_DISCRIMINATOR = createHash('sha256').update('global:guarded_pumpswap_round_trip').digest().subarray(0, 8);
const RAYDIUM_CLMM_GUARD_DISCRIMINATOR = createHash('sha256').update('global:guarded_raydium_clmm_round_trip').digest().subarray(0, 8);
export const RAYDIUM_CLMM_PROGRAM_ID = 'DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH';
const RAYDIUM_CLMM_SWAP_V2_DISCRIMINATOR = Buffer.from([43, 4, 237, 11, 26, 201, 30, 98]);
const RAYDIUM_CLMM_SIMULATION_RETURN_DISCRIMINATOR = Buffer.from('APXCLM01');

const asBigInt = (value, label) => {
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) throw new Error();
    return parsed;
  } catch {
    throw new Error('invalid_simulation_' + label);
  }
};

function decodeReturnData(returnData, guardProgramId, expectedDiscriminator = PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR) {
  if (!returnData || returnData.programId !== guardProgramId || !Array.isArray(returnData.data)
    || returnData.data[1] !== 'base64' || typeof returnData.data[0] !== 'string') {
    throw new Error('missing_atomic_route_return_data');
  }
  const data = Buffer.from(returnData.data[0], 'base64');
  if (data.length !== RETURN_DATA_LENGTH
    || !data.subarray(0, 8).equals(expectedDiscriminator)
    || data[8] !== 1) {
    throw new Error('invalid_atomic_route_return_data');
  }
  const values = [];
  for (let offset = 9; offset < data.length; offset += 8) {
    values.push(data.readBigUInt64LE(offset));
  }
  if (values.length !== 10) throw new Error('invalid_atomic_route_return_data');
  const [amountInLamports, intermediateReceivedRaw, wsolPreBalanceLamports,
    wsolPostBalanceLamports, intermediatePreBalanceRaw, intermediatePostBalanceRaw,
    minimumNetProfitLamports, networkFeeBudgetLamports, priorityFeeBudgetLamports,
    jitoTipBudgetLamports] = values;
  return {
    amountInLamports, intermediateReceivedRaw, wsolPreBalanceLamports,
    wsolPostBalanceLamports, intermediatePreBalanceRaw, intermediatePostBalanceRaw,
    minimumNetProfitLamports, networkFeeBudgetLamports, priorityFeeBudgetLamports,
    jitoTipBudgetLamports,
  };
}

function readShortVector(bytes, cursor) {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 3; i += 1) {
    if (cursor.offset >= bytes.length) throw new Error('compiled_message_truncated');
    const byte = bytes[cursor.offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return value;
    shift += 7;
  }
  throw new Error('compiled_message_shortvec_invalid');
}

function decodeCompiledTopLevelInstructions(messageBytes) {
  const bytes = Buffer.from(messageBytes);
  const cursor = { offset: 0 };
  if (bytes.length < 3) throw new Error('compiled_message_decode_failed');
  const header = {
    requiredSignatures: bytes[cursor.offset++],
    readonlySigned: bytes[cursor.offset++],
    readonlyUnsigned: bytes[cursor.offset++],
  };
  const keyCount = readShortVector(bytes, cursor);
  if (keyCount === 0 || keyCount > 256 || header.requiredSignatures > keyCount
    || header.readonlySigned > header.requiredSignatures
    || header.readonlyUnsigned > keyCount - header.requiredSignatures) {
    throw new Error('compiled_message_header_invalid');
  }
  const accountKeys = [];
  for (let i = 0; i < keyCount; i += 1) {
    if (cursor.offset + 32 > bytes.length) throw new Error('compiled_message_truncated');
    accountKeys.push(encodeBase58(bytes.subarray(cursor.offset, cursor.offset + 32)));
    cursor.offset += 32;
  }
  if (cursor.offset + 32 > bytes.length) throw new Error('compiled_message_blockhash_missing');
  cursor.offset += 32;
  const instructionCount = readShortVector(bytes, cursor);
  if (instructionCount === 0 || instructionCount > 256) throw new Error('compiled_message_instruction_count_invalid');
  const instructions = [];
  for (let i = 0; i < instructionCount; i += 1) {
    if (cursor.offset >= bytes.length) throw new Error('compiled_message_truncated');
    const programIdIndex = bytes[cursor.offset++];
    const accountCount = readShortVector(bytes, cursor);
    if (programIdIndex >= accountKeys.length || accountCount > 256
      || cursor.offset + accountCount > bytes.length) {
      throw new Error('compiled_message_instruction_invalid');
    }
    const accountIndexes = bytes.subarray(cursor.offset, cursor.offset + accountCount);
    cursor.offset += accountCount;
    const dataLength = readShortVector(bytes, cursor);
    if (cursor.offset + dataLength > bytes.length) throw new Error('compiled_message_truncated');
    const data = bytes.subarray(cursor.offset, cursor.offset + dataLength);
    cursor.offset += dataLength;
    const accounts = [...accountIndexes].map((index) => {
      const account = accountKeys[index];
      if (!account) throw new Error('compiled_message_account_index_invalid');
      return account;
    });
    instructions.push({
      programId: accountKeys[programIdIndex],
      accounts,
      dataBase64: data.toString('base64'),
    });
  }
  if (cursor.offset !== bytes.length) throw new Error('compiled_message_trailing_bytes');
  return {
    instructions,
    programIds: instructions.map((instruction) => instruction.programId),
    accountKeys,
    feePayer: accountKeys[0],
    requiredSignatures: header.requiredSignatures,
  };
}

function normalizeInnerInstructionTrace(innerInstructions, accountKeys) {
  if (!Array.isArray(innerInstructions) || !Array.isArray(accountKeys)) {
    throw new Error('missing_inner_instruction_trace');
  }
  return innerInstructions.map((group) => {
    if (!Number.isInteger(group?.index) || !Array.isArray(group.instructions)) {
      throw new Error('inner_instruction_group_invalid');
    }
    return {
      index: group.index,
      instructions: group.instructions.map((instruction) => {
        const programId = typeof instruction?.programId === 'string'
          ? instruction.programId
          : accountKeys[instruction?.programIdIndex];
        const accounts = Array.isArray(instruction?.accounts)
          ? instruction.accounts.map((account) => typeof account === 'number' ? accountKeys[account] : account)
          : null;
        if (!programId || !accounts || accounts.some((account) => typeof account !== 'string')) {
          throw new Error('inner_instruction_account_index_invalid');
        }
        if (typeof instruction.data !== 'string') throw new Error('inner_instruction_data_missing');
        return { programId, accounts, data: instruction.data };
      }),
    };
  });
}

function verifyTopLevelInstructions(instructions, programIds, guardProgramId, route, amountInLamports, poolA, poolB) {
  if (!Array.isArray(instructions) || !Array.isArray(programIds) || instructions.length !== programIds.length) {
    throw new Error('top_level_instruction_trace_missing');
  }
  const allowed = new Set([guardProgramId, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID]);
  if (programIds.some((id, index) => id !== instructions[index]?.programId || !allowed.has(id))) {
    throw new Error('unexpected_top_level_transaction_instructions');
  }
  const guards = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === guardProgramId);
  const transfers = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === SYSTEM_PROGRAM_ID);
  const syncs = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === SPL_TOKEN_PROGRAM_ID);
  if (guards.length !== 1 || transfers.length !== 1 || syncs.length !== 1) {
    throw new Error('top_level_wrap_or_guard_instruction_count_mismatch');
  }
  const transfer = transfers[0];
  const sync = syncs[0];
  const transferData = Buffer.from(transfer.ix.dataBase64 || '', 'base64');
  const syncData = Buffer.from(sync.ix.dataBase64 || '', 'base64');
  if (transferData.length !== 12 || transferData.readUInt32LE(0) !== 2
    || transferData.readBigUInt64LE(4) !== amountInLamports
    || !Array.isArray(transfer.ix.accounts) || transfer.ix.accounts.length !== 2
    || transfer.ix.accounts[0] !== route.walletAddress
    || transfer.ix.accounts[1] !== route.wsolTokenAccount) {
    throw new Error('native_sol_wrap_transfer_mismatch');
  }
  if (syncData.length !== 1 || syncData[0] !== 17
    || !Array.isArray(sync.ix.accounts) || sync.ix.accounts.length !== 1
    || sync.ix.accounts[0] !== route.wsolTokenAccount) {
    throw new Error('wsol_sync_native_instruction_missing');
  }
  const guardInstruction = guards[0].ix;
  const guardData = Buffer.from(guardInstruction.dataBase64 || '', 'base64');
  if (guardData.length !== 64 || !guardData.subarray(0, 8).equals(GUARD_ROUTE_DISCRIMINATOR)
    || guardData.readBigUInt64LE(8) !== amountInLamports
    || guardData.readBigUInt64LE(32) !== asBigInt(route.minimumNetProfitLamports, 'route_profit_floor')
    || guardData.readBigUInt64LE(56) !== 0n
    || !Array.isArray(guardInstruction.accounts) || guardInstruction.accounts.length !== 19
    || guardInstruction.accounts[0] !== route.walletAddress
    || guardInstruction.accounts[1] !== route.wsolTokenAccount
    || guardInstruction.accounts[2] !== route.intermediateTokenAccount
    || guardInstruction.accounts[13] !== poolA
    || guardInstruction.accounts[16] !== poolB) {
    throw new Error('atomic_guard_instruction_data_or_account_order_mismatch');
  }
  if (!(transfer.index < sync.index && sync.index < guards[0].index)) {
    throw new Error('native_sol_wrap_must_precede_atomic_guard');
  }
  return { instruction: guardInstruction, index: guards[0].index, data: guardData };
}

export function verifyTopLevelRaydiumClmmInstructions(instructions, programIds, guardProgramId, route, amountInLamports, poolA, poolB, clmmProgramId) {
  if (!Array.isArray(instructions) || !Array.isArray(programIds) || instructions.length !== programIds.length) {
    throw new Error('top_level_instruction_trace_missing');
  }
  const allowed = new Set([guardProgramId, COMPUTE_BUDGET_PROGRAM_ID, SYSTEM_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID]);
  if (programIds.some((id, index) => id !== instructions[index]?.programId || !allowed.has(id))) {
    throw new Error('unexpected_top_level_transaction_instructions');
  }
  const guards = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === guardProgramId);
  const transfers = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === SYSTEM_PROGRAM_ID);
  const syncs = instructions.map((ix, index) => ({ ix, index })).filter(({ ix }) => ix.programId === SPL_TOKEN_PROGRAM_ID);
  if (guards.length !== 1 || transfers.length !== 1 || syncs.length !== 1) throw new Error('top_level_wrap_or_guard_instruction_count_mismatch');
  const transfer = transfers[0], sync = syncs[0], guardInstruction = guards[0].ix;
  const transferData = Buffer.from(transfer.ix.dataBase64 || '', 'base64');
  const syncData = Buffer.from(sync.ix.dataBase64 || '', 'base64');
  if (transferData.length !== 12 || transferData.readUInt32LE(0) !== 2
    || transferData.readBigUInt64LE(4) !== amountInLamports
    || transfer.ix.accounts?.length !== 2 || transfer.ix.accounts[0] !== route.walletAddress
    || transfer.ix.accounts[1] !== route.wsolTokenAccount) throw new Error('native_sol_wrap_transfer_mismatch');
  if (syncData.length !== 1 || syncData[0] !== 17 || sync.ix.accounts?.length !== 1
    || sync.ix.accounts[0] !== route.wsolTokenAccount) throw new Error('wsol_sync_native_instruction_missing');
  const data = Buffer.from(guardInstruction.dataBase64 || '', 'base64');
  const accounts = guardInstruction.accounts;
  if (data.length !== 97 || !data.subarray(0, 8).equals(RAYDIUM_CLMM_GUARD_DISCRIMINATOR)
    || data.readBigUInt64LE(8) !== amountInLamports
    || data.readBigUInt64LE(65) !== asBigInt(route.minimumNetProfitLamports, 'route_profit_floor')
    || data.readBigUInt64LE(89) !== 0n
    || !Array.isArray(accounts) || accounts.length < 21
    || accounts[0] !== route.walletAddress || accounts[1] !== route.wsolTokenAccount
    || accounts[2] !== route.intermediateTokenAccount || accounts[5] !== poolA
    || accounts[10] !== poolB || accounts[18] !== clmmProgramId) {
    throw new Error('raydium_clmm_guard_instruction_data_or_account_order_mismatch');
  }
  const firstCount = data[64];
  const remainingCount = accounts.length - 19;
  if (firstCount < 1 || firstCount >= remainingCount || firstCount > 8
    || remainingCount - firstCount < 1 || remainingCount - firstCount > 8) {
    throw new Error('raydium_clmm_remaining_account_groups_invalid');
  }
  if (!(transfer.index < sync.index && sync.index < guards[0].index)) throw new Error('native_sol_wrap_must_precede_atomic_guard');
  return { instruction: guardInstruction, index: guards[0].index, data, firstCount };
}

export function verifyRaydiumClmmInnerInstructions(innerInstructions, clmmProgramId, {
  guardInstructionIndex, guardAccounts, guardData, amountInLamports, intermediateReceivedRaw,
}) {
  if (!Array.isArray(innerInstructions) || !Number.isInteger(guardInstructionIndex) || guardInstructionIndex < 0
    || !Array.isArray(guardAccounts) || guardAccounts.length < 21) throw new Error('raydium_clmm_inner_trace_invalid');
  const groups = innerInstructions.filter((group) => group?.index === guardInstructionIndex);
  const unrelated = innerInstructions.filter((group) => group?.index !== guardInstructionIndex)
    .flatMap((group) => Array.isArray(group?.instructions) ? group.instructions : [])
    .filter((ix) => ix?.programId === clmmProgramId);
  if (groups.length !== 1 || unrelated.length) throw new Error('raydium_clmm_cpi_not_scoped_to_atomic_guard');
  const swaps = (groups[0].instructions || []).filter((ix) => ix?.programId === clmmProgramId);
  if (swaps.length !== 2) throw new Error('raydium_clmm_cpi_count_mismatch');
  const firstCount = guardData[64];
  const firstRemaining = guardAccounts.slice(19, 19 + firstCount);
  const secondRemaining = guardAccounts.slice(19 + firstCount);
  const expected = [
    {
      accounts: [guardAccounts[0], guardAccounts[6], guardAccounts[5], guardAccounts[1], guardAccounts[2],
        guardAccounts[8], guardAccounts[9], guardAccounts[7], guardAccounts[15], guardAccounts[16],
        guardAccounts[17], guardAccounts[3], guardAccounts[4], ...firstRemaining],
      amount: amountInLamports, minimum: guardData.readBigUInt64LE(16), sqrt: guardData.readBigUInt64LE(32)
        + (guardData.readBigUInt64LE(40) << 64n), remaining: firstRemaining,
    },
    {
      accounts: [guardAccounts[0], guardAccounts[11], guardAccounts[10], guardAccounts[2], guardAccounts[1],
        guardAccounts[14], guardAccounts[13], guardAccounts[12], guardAccounts[15], guardAccounts[16],
        guardAccounts[17], guardAccounts[4], guardAccounts[3], ...secondRemaining],
      amount: intermediateReceivedRaw, minimum: guardData.readBigUInt64LE(24), sqrt: guardData.readBigUInt64LE(48)
        + (guardData.readBigUInt64LE(56) << 64n), remaining: secondRemaining,
    },
  ];
  for (let i = 0; i < expected.length; i += 1) {
    const instruction = swaps[i], wanted = expected[i];
    if (!Array.isArray(instruction.accounts) || instruction.accounts.length !== wanted.accounts.length
      || instruction.accounts.some((account, index) => account !== wanted.accounts[index])) {
      throw new Error('raydium_clmm_cpi_account_order_or_identity_mismatch');
    }
    const data = Buffer.from(decodeBase58(instruction.data || ''));
    if (data.length !== 41 || !data.subarray(0, 8).equals(RAYDIUM_CLMM_SWAP_V2_DISCRIMINATOR)
      || data.readBigUInt64LE(8) !== wanted.amount || data.readBigUInt64LE(16) !== wanted.minimum
      || (data.readBigUInt64LE(24) + (data.readBigUInt64LE(32) << 64n)) !== wanted.sqrt
      || data[40] !== 1) throw new Error('raydium_clmm_cpi_data_or_amount_mismatch');
  }
  return swaps.map((ix) => ix.programId);
}

function verifyPumpSwapInnerInstructions(innerInstructions, pumpSwapProgramId, {
  guardInstructionIndex, poolA, poolB, guardAccounts, amountInLamports,
  minimumIntermediateOut, minimumReturn, intermediateReceivedRaw,
}) {
  if (!Array.isArray(innerInstructions)) throw new Error('missing_inner_instruction_trace');
  if (!Number.isInteger(guardInstructionIndex) || guardInstructionIndex < 0) {
    throw new Error('atomic_guard_trace_index_invalid');
  }
  if (!Array.isArray(guardAccounts) || guardAccounts.length !== 19) {
    throw new Error('atomic_guard_account_trace_invalid');
  }
  const guardGroups = innerInstructions.filter((group) => group?.index === guardInstructionIndex);
  const unrelatedPumpInstructions = innerInstructions
    .filter((group) => group?.index !== guardInstructionIndex)
    .flatMap((group) => Array.isArray(group?.instructions) ? group.instructions : [])
    .filter((instruction) => instruction?.programId === pumpSwapProgramId);
  if (unrelatedPumpInstructions.length !== 0 || guardGroups.length !== 1) {
    throw new Error('pump_swap_cpi_not_scoped_to_atomic_guard');
  }
  const pumpInstructions = (Array.isArray(guardGroups[0].instructions) ? guardGroups[0].instructions : [])
    .filter((instruction) => instruction?.programId === pumpSwapProgramId);
  if (pumpInstructions.length !== 2) throw new Error('pump_swap_cpi_count_mismatch');
  const shared = [
    guardAccounts[0], guardAccounts[7], guardAccounts[4], guardAccounts[3],
    guardAccounts[2], guardAccounts[1],
  ];
  const expected = [
    {
      pool: poolA,
      accounts: [
        poolA, ...shared, guardAccounts[14], guardAccounts[15],
        guardAccounts[5], guardAccounts[5], guardAccounts[6], guardAccounts[8],
        guardAccounts[9], guardAccounts[10], guardAccounts[11], guardAccounts[12],
      ],
      discriminator: PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR,
      amountIn: amountInLamports,
      minimumOut: minimumIntermediateOut,
    },
    {
      pool: poolB,
      accounts: [
        poolB, ...shared, guardAccounts[17], guardAccounts[18],
        guardAccounts[5], guardAccounts[5], guardAccounts[6], guardAccounts[8],
        guardAccounts[9], guardAccounts[10], guardAccounts[11], guardAccounts[12],
      ],
      discriminator: PUMP_SWAP_SELL_V2_DISCRIMINATOR,
      amountIn: intermediateReceivedRaw,
      minimumOut: minimumReturn,
    },
  ];
  for (let i = 0; i < expected.length; i += 1) {
    const instruction = pumpInstructions[i];
    const wanted = expected[i];
    if (!Array.isArray(instruction.accounts)
      || instruction.accounts.length !== wanted.accounts.length
      || instruction.accounts.some((account, index) => account !== wanted.accounts[index])) {
      throw new Error('pump_swap_cpi_account_order_or_identity_mismatch');
    }
    if (typeof instruction.data !== 'string') throw new Error('pump_swap_cpi_data_missing');
    const data = Buffer.from(decodeBase58(instruction.data));
    if (data.length !== 24 || !data.subarray(0, 8).equals(wanted.discriminator)) {
      throw new Error('pump_swap_cpi_discriminator_or_data_length_mismatch');
    }
    if (data.readBigUInt64LE(8) !== wanted.amountIn
      || data.readBigUInt64LE(16) !== wanted.minimumOut) {
      throw new Error('pump_swap_cpi_amount_or_minimum_output_mismatch');
    }
  }
  return pumpInstructions.map((instruction) => instruction.programId);
}

async function rpc(fetchImpl, rpcUrl, method, params = []) {
  const response = await fetchImpl(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('solana_rpc_http_' + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error('solana_rpc_' + method + '_failed: ' + String(payload.error.message || 'unknown').slice(0, 180));
  if (!Object.hasOwn(payload, 'result')) throw new Error('solana_rpc_' + method + '_missing_result');
  return payload.result;
}

/**
 * Simulates an already-constructed unsigned transaction. It never signs or sends.
 * messageBytes must be the exact compiled message bytes serialized in transactionBase64.
 */
export async function simulateDevnetAtomicRoute({
  rpcUrl = 'https://api.devnet.solana.com',
  fetchImpl = globalThis.fetch,
  transactionBase64,
  messageBytes,
  signed,
  submitted,
  guardProgramId,
  pumpSwapProgramId,
  raydiumClmmProgramId = RAYDIUM_CLMM_PROGRAM_ID,
  topLevelProgramIds,
  topLevelInstructions,
  poolA,
  poolB,
  route,
}) {
  if (typeof fetchImpl !== 'function') throw new Error('fetch_unavailable');
  if (signed !== false || submitted !== false) throw new Error('unsigned_unsent_transaction_required');
  if (!rpcUrl.startsWith('https://')) throw new Error('devnet_rpc_https_required');
  if (typeof transactionBase64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(transactionBase64)) {
    throw new Error('unsigned_transaction_base64_required');
  }
  if (!(messageBytes instanceof Uint8Array) || messageBytes.length === 0) throw new Error('compiled_message_bytes_required');
  const wireTransaction = Buffer.from(transactionBase64, 'base64');
  if (wireTransaction.length <= 65 || wireTransaction[0] !== 1
    || wireTransaction.subarray(1, 65).some((byte) => byte !== 0)
    || !wireTransaction.subarray(65).equals(Buffer.from(messageBytes))) {
    throw new Error('wire_transaction_must_be_unsigned_and_match_compiled_message');
  }
  if (!guardProgramId || !poolA || !poolB || poolA === poolB) {
    throw new Error('atomic_route_program_and_pool_identity_required');
  }
  const isRaydiumClmm = route?.legA?.protocol === 'raydiumClmm'
    || route?.legA?.protocol === 'raydium_clmm' || route?.legA?.venue === 'raydium_clmm';
  const expectedDexProgramId = isRaydiumClmm ? raydiumClmmProgramId : pumpSwapProgramId;
  if (!expectedDexProgramId) throw new Error('atomic_route_dex_program_id_required');
  if (isRaydiumClmm && raydiumClmmProgramId !== RAYDIUM_CLMM_PROGRAM_ID) {
    throw new Error('unexpected_raydium_clmm_program_id');
  }
  if (!Array.isArray(topLevelProgramIds) || topLevelProgramIds.filter((id) => id === guardProgramId).length !== 1) {
    throw new Error('unexpected_top_level_transaction_instructions');
  }
  if (!route || route.chain !== 'solana' || route.network !== 'devnet'
    || !route.walletAddress || !route.wsolTokenAccount || !route.intermediateTokenAccount
    || !route.mintIntermediate || route.mintIn !== route.mintOut
    || route.legA?.poolAddress !== poolA || route.legB?.poolAddress !== poolB
    || route.legA?.programId !== expectedDexProgramId || route.legB?.programId !== expectedDexProgramId
    || !Number.isFinite(Number(route.solPriceUsd)) || Number(route.solPriceUsd) <= 0
    || !route.amountInLamports || !route.minimumNetProfitLamports) {
    throw new Error('atomic_route_identity_incomplete');
  }

  const genesisHash = await rpc(fetchImpl, rpcUrl, 'getGenesisHash');
  if (genesisHash !== SOLANA_DEVNET_GENESIS_HASH) throw new Error('rpc_cluster_is_not_solana_devnet');

  const simulation = await rpc(fetchImpl, rpcUrl, 'simulateTransaction', [
    transactionBase64,
    {
      commitment: 'confirmed',
      encoding: 'base64',
      sigVerify: false,
      replaceRecentBlockhash: false,
      innerInstructions: true,
      innerInstructionsEncoding: 'jsonParsed',
    },
  ]);
  const value = simulation?.value;
  const slot = Number(simulation?.context?.slot);
  if (!value || value.err !== null || !Number.isSafeInteger(slot) || slot <= 0) {
    throw new Error('devnet_atomic_transaction_simulation_failed');
  }

  const routeAmount = asBigInt(route.amountInLamports, 'route_amount');
  const compiledTrace = decodeCompiledTopLevelInstructions(messageBytes);
  if (compiledTrace.feePayer !== route.walletAddress || compiledTrace.requiredSignatures !== 1) {
    throw new Error('compiled_message_fee_payer_or_signer_mismatch');
  }
  if (JSON.stringify(compiledTrace.instructions) !== JSON.stringify(topLevelInstructions)
    || JSON.stringify(compiledTrace.programIds) !== JSON.stringify(topLevelProgramIds)) {
    throw new Error('caller_instruction_metadata_does_not_match_compiled_message');
  }
  const guardTrace = isRaydiumClmm
    ? verifyTopLevelRaydiumClmmInstructions(
      compiledTrace.instructions, compiledTrace.programIds, guardProgramId, route, routeAmount, poolA, poolB, raydiumClmmProgramId,
    )
    : verifyTopLevelInstructions(
      compiledTrace.instructions, compiledTrace.programIds, guardProgramId, route, routeAmount, poolA, poolB,
    );
  const measured = decodeReturnData(
    value.returnData, guardProgramId,
    isRaydiumClmm ? RAYDIUM_CLMM_SIMULATION_RETURN_DISCRIMINATOR : PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR,
  );
  if (routeAmount !== measured.amountInLamports
    || asBigInt(route.minimumNetProfitLamports, 'route_profit_floor') !== measured.minimumNetProfitLamports) {
    throw new Error('simulation_route_amount_or_profit_floor_mismatch');
  }
  const guardData = guardTrace.data;
  const minimumIntermediateOut = guardData.readBigUInt64LE(16);
  const minimumReturn = guardData.readBigUInt64LE(24);
  if (minimumIntermediateOut <= 0n || minimumReturn <= 0n) {
    throw new Error('simulation_guard_output_floors_invalid');
  }
  const innerInstructionTrace = normalizeInnerInstructionTrace(
    value.innerInstructions, compiledTrace.accountKeys,
  );
  const invokedProgramIds = isRaydiumClmm
    ? verifyRaydiumClmmInnerInstructions(innerInstructionTrace, raydiumClmmProgramId, {
      guardInstructionIndex: guardTrace.index, guardAccounts: guardTrace.instruction.accounts,
      guardData, amountInLamports: routeAmount, intermediateReceivedRaw: measured.intermediateReceivedRaw,
    })
    : verifyPumpSwapInnerInstructions(innerInstructionTrace, pumpSwapProgramId, {
      guardInstructionIndex: guardTrace.index,
      poolA, poolB, guardAccounts: guardTrace.instruction.accounts,
      amountInLamports: routeAmount, minimumIntermediateOut, minimumReturn,
      intermediateReceivedRaw: measured.intermediateReceivedRaw,
    });
  const feeLamports = asBigInt(value.fee, 'network_fee');
  const grossWsolDelta = measured.wsolPostBalanceLamports - measured.wsolPreBalanceLamports;
  if (measured.intermediateReceivedRaw <= 0n
    || measured.intermediatePostBalanceRaw !== measured.intermediatePreBalanceRaw
    || measured.amountInLamports <= 0n
    || grossWsolDelta <= 0n) {
    throw new Error('atomic_route_balance_delta_invalid');
  }
  const feeBudget = measured.networkFeeBudgetLamports + measured.priorityFeeBudgetLamports;
  if (feeLamports > feeBudget || measured.jitoTipBudgetLamports !== 0n) {
    throw new Error('simulation_cost_budget_mismatch');
  }
  if (grossWsolDelta < feeLamports) throw new Error('simulation_fee_exceeds_wsol_profit');
  const netProfitLamports = grossWsolDelta - feeLamports;
  if (netProfitLamports < measured.minimumNetProfitLamports) {
    throw new Error('simulation_net_profit_floor_not_met');
  }

  return {
    source: 'solana_devnet_simulateTransaction',
    verified: true,
    success: true,
    atomic: true,
    err: null,
    clusterGenesisHash: genesisHash,
    slot,
    transactionMessageHash: createHash('sha256').update(Buffer.from(messageBytes)).digest('hex'),
    invokedProgramIds,
    topLevelProgramIds: [...topLevelProgramIds],
    topLevelInstructions,
    amountInLamports: measured.amountInLamports.toString(),
    intermediateReceivedRaw: measured.intermediateReceivedRaw.toString(),
    intermediatePreBalanceRaw: measured.intermediatePreBalanceRaw.toString(),
    intermediatePostBalanceRaw: measured.intermediatePostBalanceRaw.toString(),
    wsolPreBalanceLamports: measured.wsolPreBalanceLamports.toString(),
    wsolPostBalanceLamports: measured.wsolPostBalanceLamports.toString(),
    grossWsolProfitLamports: grossWsolDelta.toString(),
    feeLamports: feeLamports.toString(),
    netProfitLamports: netProfitLamports.toString(),
    minimumNetProfitLamports: measured.minimumNetProfitLamports.toString(),
    networkFeeBudgetLamports: measured.networkFeeBudgetLamports.toString(),
    priorityFeeBudgetLamports: measured.priorityFeeBudgetLamports.toString(),
    jitoTipBudgetLamports: measured.jitoTipBudgetLamports.toString(),
    solPriceUsd: Number(route.solPriceUsd),
    signed: false,
    submitted: false,
  };
}
