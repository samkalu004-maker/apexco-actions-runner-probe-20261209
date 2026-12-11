import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { decode as decodeTestBase58, encode as encodeBase58 } from '../src/bs58.js';
import { SOLANA_DEVNET_GENESIS_HASH } from '../src/solana-pool-discovery.js';
import {
  PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR,
  PUMP_SWAP_SELL_V2_DISCRIMINATOR,
  PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR,
  simulateDevnetAtomicRoute,
} from '../src/devnet-simulation.js';

const GUARD = encodeBase58(Buffer.alloc(32, 1));
const PUMP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const POOL_A = encodeBase58(Buffer.alloc(32, 2));
const POOL_B = encodeBase58(Buffer.alloc(32, 3));
const WALLET = encodeBase58(Buffer.alloc(32, 4));
const WSOL_ATA = encodeBase58(Buffer.alloc(32, 5));
const TOKEN_ATA = encodeBase58(Buffer.alloc(32, 6));
const MINT = encodeBase58(Buffer.alloc(32, 7));
const b58 = (bytes) => encodeBase58(bytes);
const keyFor = (value) => {
  try {
    const decoded = decodeTestBase58(value);
    if (decoded.length === 32) return value;
  } catch {}
  return encodeBase58(createHash('sha256').update(value).digest());
};
const shortVec = (value) => {
  const bytes = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
};
const instructionData = (disc, amountIn = 100n, minimumOut = 80n) => {
  const data = Buffer.alloc(24);
  disc.copy(data, 0);
  data.writeBigUInt64LE(amountIn, 8);
  data.writeBigUInt64LE(minimumOut, 16);
  return b58(data);
};
const cpiAccounts = (pool, baseVault, quoteVault) => [
  pool, WALLET, ...['global', MINT, 'wsol-mint', TOKEN_ATA, WSOL_ATA,
    baseVault, quoteVault, 'token-program', 'token-program', 'system-program',
    'volume', 'fee', 'buyback', 'event'].map(keyFor), PUMP,
];
const buyCpi = () => ({
  programId: PUMP, accounts: cpiAccounts(POOL_A, 'vault-a', 'quote-a'),
  data: instructionData(PUMP_SWAP_BUY_EXACT_QUOTE_IN_V2_DISCRIMINATOR, 100n, 80n),
});
const sellCpi = () => ({
  programId: PUMP, accounts: cpiAccounts(POOL_B, 'vault-b', 'quote-b'),
  data: instructionData(PUMP_SWAP_SELL_V2_DISCRIMINATOR, 90n, 100n),
});
const returnData = ({ wsolBefore = 1000n, wsolAfter = 6200n, intermediateBefore = 50n,
  intermediateAfter = 50n, amountIn = 100n, received = 90n, minProfit = 100n,
  networkBudget = 5000n, priorityBudget = 0n, jitoBudget = 0n } = {}) => {
  const parts = [PUMP_SWAP_SIMULATION_RETURN_DISCRIMINATOR, Buffer.from([1])];
  for (const value of [amountIn, received, wsolBefore, wsolAfter, intermediateBefore,
    intermediateAfter, minProfit, networkBudget, priorityBudget, jitoBudget]) {
    const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); parts.push(bytes);
  }
  return Buffer.concat(parts).toString('base64');
};
const route = {
  chain: 'solana', network: 'devnet', walletAddress: WALLET,
  wsolTokenAccount: WSOL_ATA, intermediateTokenAccount: TOKEN_ATA,
  mintIn: 'So11111111111111111111111111111111111111112',
  mintOut: 'So11111111111111111111111111111111111111112',
  mintIntermediate: MINT, solPriceUsd: 100, amountInLamports: '100', minimumNetProfitLamports: '100',
  legA: { poolAddress: POOL_A, programId: PUMP }, legB: { poolAddress: POOL_B, programId: PUMP },
};
function fetchMock({ genesis = SOLANA_DEVNET_GENESIS_HASH, err = null, data = null,
  fee = 5000, cpis = null, compiledCpis = null, slot = 123 } = {}) {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    if (body.method === 'getGenesisHash') return { ok: true, json: async () => ({ result: genesis }) };
    if (body.method === 'simulateTransaction') return { ok: true, json: async () => ({
      result: { context: { slot }, value: {
        err, fee, returnData: { programId: GUARD, data: [data || returnData(), 'base64'] },
        innerInstructions: [{ index: 3, instructions: compiledCpis || cpis || [
          buyCpi(),
          sellCpi(),
        ] }],
      } },
    }) };
    throw new Error('unexpected_rpc_method');
  };
  return { fetchImpl, calls };
}
const compileUnsigned = (instructions) => {
  const programIds = [...new Set(instructions.map((instruction) => instruction.programId))];
  const accountKeys = [WALLET];
  for (const instruction of instructions) {
    for (const account of instruction.accounts) {
      const key = keyFor(account);
      if (!accountKeys.includes(key) && !programIds.includes(account)) accountKeys.push(key);
    }
  }
  for (const programId of programIds) {
    const key = keyFor(programId);
    if (!accountKeys.includes(key)) accountKeys.push(key);
  }
  const keyIndex = new Map(accountKeys.map((key, index) => [key, index]));
  const compiled = instructions.map((instruction) => ({
    programId: keyFor(instruction.programId),
    accounts: instruction.accounts.map(keyFor),
    data: Buffer.from(instruction.dataBase64, 'base64'),
  }));
  const messageParts = [
    Buffer.from([1, 0, programIds.length]),
    shortVec(accountKeys.length),
    ...accountKeys.map((key) => decodeTestBase58(key)),
    Buffer.alloc(32, 9),
    shortVec(compiled.length),
  ];
  for (const instruction of compiled) {
    messageParts.push(Buffer.from([keyIndex.get(instruction.programId)]));
    messageParts.push(shortVec(instruction.accounts.length));
    messageParts.push(Buffer.from(instruction.accounts.map((key) => keyIndex.get(key))));
    messageParts.push(shortVec(instruction.data.length), instruction.data);
  }
  const messageBytes = Buffer.concat(messageParts);
  const transactionBase64 = Buffer.concat([shortVec(1), Buffer.alloc(64), messageBytes]).toString('base64');
  const topLevelProgramIds = compiled.map((instruction) => instruction.programId);
  const topLevelInstructions = compiled.map((instruction) => ({
    programId: instruction.programId,
    accounts: instruction.accounts,
    dataBase64: instruction.data.toString('base64'),
  }));
  return { messageBytes, transactionBase64, topLevelProgramIds, topLevelInstructions, accountKeys };
};
const args = (fetchImpl, overrides = {}) => {
  const topLevelInstructions = [
    { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], dataBase64: '' },
    { programId: '11111111111111111111111111111111', accounts: [WALLET, WSOL_ATA], dataBase64: (() => { const data = Buffer.alloc(12); data.writeUInt32LE(2, 0); data.writeBigUInt64LE(100n, 4); return data.toString('base64'); })() },
    { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', accounts: [WSOL_ATA], dataBase64: Buffer.from([17]).toString('base64') },
    { programId: GUARD, accounts: [WALLET, WSOL_ATA, TOKEN_ATA, 'wsol-mint', MINT, 'token-program', 'system-program', 'global', 'volume', 'fee', 'buyback', 'event', PUMP, POOL_A, 'vault-a', 'quote-a', POOL_B, 'vault-b', 'quote-b'].map(keyFor), dataBase64: (() => { const data = Buffer.alloc(64); createHash('sha256').update('global:guarded_pumpswap_round_trip').digest().subarray(0, 8).copy(data, 0); data.writeBigUInt64LE(100n, 8); data.writeBigUInt64LE(80n, 16); data.writeBigUInt64LE(100n, 24); data.writeBigUInt64LE(100n, 32); return data.toString('base64'); })() },
  ];
  const wire = compileUnsigned(overrides.topLevelInstructions || topLevelInstructions);
  return {
    fetchImpl, ...wire, signed: false, submitted: false, guardProgramId: GUARD,
    pumpSwapProgramId: PUMP, poolA: POOL_A, poolB: POOL_B, route, ...overrides,
  };
};

test('resolves standard compiled RPC inner-instruction account indexes', async () => {
  const wire = args(() => {});
  const keyIndex = new Map(wire.accountKeys.map((key, index) => [key, index]));
  const compiled = [buyCpi(), sellCpi()].map((instruction) => ({
    programIdIndex: keyIndex.get(PUMP),
    accounts: instruction.accounts.map((account) => keyIndex.get(keyFor(account))),
    data: instruction.data,
  }));
  const mock = fetchMock({ compiledCpis: compiled });
  const result = await simulateDevnetAtomicRoute(args(mock.fetchImpl));
  assert.equal(result.verified, true);
  assert.equal(result.invokedProgramIds.length, 2);
});

test('verifies Devnet atomic PumpSwap CPI trace and exact WSOL/token deltas', async () => {
  const mock = fetchMock();
  const result = await simulateDevnetAtomicRoute(args(mock.fetchImpl));
  assert.equal(result.verified, true);
  assert.equal(result.atomic, true);
  assert.equal(result.grossWsolProfitLamports, '5200');
  assert.equal(result.feeLamports, '5000');
  assert.equal(result.netProfitLamports, '200');
  assert.equal(result.intermediatePreBalanceRaw, result.intermediatePostBalanceRaw);
  assert.equal(result.invokedProgramIds.length, 2);
  assert.equal(result.transactionMessageHash.length, 64);
  assert.equal(mock.calls[1].params[1].sigVerify, false);
  assert.equal(mock.calls[1].params[1].replaceRecentBlockhash, false);
});

test('rejects non-Devnet RPC, failed simulation and missing return evidence', async () => {
  const wrongCluster = fetchMock({ genesis: 'mainnet-genesis' });
  await assert.rejects(simulateDevnetAtomicRoute(args(wrongCluster.fetchImpl)), /not_solana_devnet/);
  const failed = fetchMock({ err: { InstructionError: [0, 'Custom'] } });
  await assert.rejects(simulateDevnetAtomicRoute(args(failed.fetchImpl)), /simulation_failed/);
  const missing = fetchMock({ data: Buffer.alloc(89).toString('base64') });
  await assert.rejects(simulateDevnetAtomicRoute(args(missing.fetchImpl)), /return_data/);
});

test('rejects missing or reordered PumpSwap CPI calls and pool identities', async () => {
  const oneLeg = fetchMock({ cpis: [buyCpi()] });
  await assert.rejects(simulateDevnetAtomicRoute(args(oneLeg.fetchImpl)), /cpi_count/);
  const swapped = fetchMock({ cpis: [
    { ...buyCpi(), accounts: cpiAccounts(POOL_B, 'vault-b', 'quote-b') },
    { ...sellCpi(), accounts: cpiAccounts(POOL_A, 'vault-a', 'quote-a') },
  ] });
  await assert.rejects(simulateDevnetAtomicRoute(args(swapped.fetchImpl)), /account_order_or_identity/);
});

test('rejects altered PumpSwap CPI input, minimum output, and account identity', async () => {
  const wrongAmount = buyCpi();
  const wrongData = Buffer.from(decodeTestBase58(wrongAmount.data));
  wrongData.writeBigUInt64LE(101n, 8);
  wrongAmount.data = b58(wrongData);
  const badAmount = fetchMock({ cpis: [wrongAmount, sellCpi()] });
  await assert.rejects(simulateDevnetAtomicRoute(args(badAmount.fetchImpl)), /amount_or_minimum_output/);

  const wrongAccounts = buyCpi();
  wrongAccounts.accounts[5] = WALLET;
  const badAccount = fetchMock({ cpis: [wrongAccounts, sellCpi()] });
  await assert.rejects(simulateDevnetAtomicRoute(args(badAccount.fetchImpl)), /account_order_or_identity/);
});

test('requires both PumpSwap CPIs to originate from the atomic guard instruction', async () => {
  const mock = fetchMock();
  const valid = args(mock.fetchImpl);
  const misplaced = async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.method === 'getGenesisHash') return { ok: true, json: async () => ({ result: SOLANA_DEVNET_GENESIS_HASH }) };
    if (body.method === 'simulateTransaction') return { ok: true, json: async () => ({
      result: { context: { slot: 123 }, value: {
        err: null, fee: 5000,
        returnData: { programId: GUARD, data: [returnData(), 'base64'] },
        innerInstructions: [{ index: 2, instructions: [buyCpi(), sellCpi()] }],
      } },
    }) };
    throw new Error('unexpected_rpc_method');
  };
  await assert.rejects(
    simulateDevnetAtomicRoute({ ...valid, fetchImpl: misplaced }),
    /pump_swap_cpi_not_scoped_to_atomic_guard/,
  );
});

test('rejects intermediate token residue, under-floor profit and inadequate fee budget', async () => {
  const residue = fetchMock({ data: returnData({ intermediateAfter: 51n }) });
  await assert.rejects(simulateDevnetAtomicRoute(args(residue.fetchImpl)), /balance_delta_invalid/);
  const belowFloor = fetchMock({ data: returnData({ wsolAfter: 5050n, minProfit: 100n }) });
  await assert.rejects(simulateDevnetAtomicRoute(args(belowFloor.fetchImpl)), /fee_exceeds_wsol_profit|profit_floor/);
  const feeMismatch = fetchMock({ fee: 6000 });
  await assert.rejects(simulateDevnetAtomicRoute(args(feeMismatch.fetchImpl)), /cost_budget/);
});

test('rejects a modified guard instruction account order or input amount', async () => {
  const mock = fetchMock();
  const valid = args(mock.fetchImpl);
  const reordered = valid.topLevelInstructions.map((instruction) => ({ ...instruction, accounts: [...instruction.accounts] }));
  [reordered[3].accounts[13], reordered[3].accounts[16]] = [reordered[3].accounts[16], reordered[3].accounts[13]];
  await assert.rejects(simulateDevnetAtomicRoute({ ...valid, topLevelInstructions: reordered }), /caller_instruction_metadata_does_not_match_compiled_message/);
  const wrongAmount = valid.topLevelInstructions.map((instruction) => ({ ...instruction, accounts: [...instruction.accounts] }));
  const guardData = Buffer.from(wrongAmount[3].dataBase64, 'base64');
  guardData.writeBigUInt64LE(101n, 8);
  wrongAmount[3].dataBase64 = guardData.toString('base64');
  await assert.rejects(simulateDevnetAtomicRoute({ ...valid, topLevelInstructions: wrongAmount }), /caller_instruction_metadata_does_not_match_compiled_message/);
});

test('rejects extra accounts on the native wrap, SyncNative, and atomic guard instructions', async () => {
  const mock = fetchMock();
  const valid = args(mock.fetchImpl);
  for (const [index, reason] of [[1, /native_sol_wrap_transfer_mismatch/], [2, /wsol_sync_native_instruction_missing/], [3, /atomic_guard_instruction_data_or_account_order_mismatch/]]) {
    const altered = valid.topLevelInstructions.map((instruction) => ({
      ...instruction, accounts: [...instruction.accounts],
    }));
    altered[index].accounts.push(keyFor('unexpected-extra-account'));
    const wire = compileUnsigned(altered);
    await assert.rejects(
      simulateDevnetAtomicRoute({ ...valid, ...wire }),
      reason,
    );
  }
});

test('requires exact native SOL wrap and SyncNative before the guard', async () => {
  const mock = fetchMock();
  const badTransfer = args(mock.fetchImpl, { topLevelInstructions: [
    { programId: 'ComputeBudget111111111111111111111111111111', accounts: [], dataBase64: '' },
    { programId: '11111111111111111111111111111111', accounts: [WALLET, WSOL_ATA], dataBase64: Buffer.alloc(12).toString('base64') },
    { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', accounts: [WSOL_ATA], dataBase64: Buffer.from([17]).toString('base64') },
    { programId: GUARD, accounts: [WALLET], dataBase64: '' },
  ] });
  await assert.rejects(simulateDevnetAtomicRoute(badTransfer), /native_sol_wrap_transfer_mismatch/);
});

test('rejects nonzero wire signatures and mismatched compiled message bytes', async () => {
  const mock = fetchMock();
  const signedWire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 1), Buffer.from([4, 5, 6])]).toString('base64');
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { transactionBase64: signedWire })), /wire_transaction/);
  const mismatchedWire = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), Buffer.from([7, 8, 9])]).toString('base64');
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { transactionBase64: mismatchedWire })), /wire_transaction/);
});

test('rejects signed or already-submitted transaction metadata', async () => {
  const mock = fetchMock();
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { signed: true })), /unsigned_unsent/);
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { submitted: true })), /unsigned_unsent/);
});

test('rejects unexpected top-level programs and duplicate guard instructions', async () => {
  const mock = fetchMock();
  const valid = args(mock.fetchImpl);
  const unexpected = valid.topLevelInstructions.map((instruction) => ({
    ...instruction, accounts: [...instruction.accounts],
  }));
  unexpected[0].programId = '11111111111111111111111111111111';
  await assert.rejects(
    simulateDevnetAtomicRoute({ ...valid, ...compileUnsigned(unexpected) }),
    /top_level/,
  );
  const duplicateGuard = [...valid.topLevelInstructions, {
    ...valid.topLevelInstructions[3], accounts: [...valid.topLevelInstructions[3].accounts],
  }];
  await assert.rejects(
    simulateDevnetAtomicRoute({ ...valid, ...compileUnsigned(duplicateGuard) }),
    /top_level/,
  );
});

test('rejects same-pool, incomplete route and non-HTTPS RPC configuration', async () => {
  const mock = fetchMock();
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { poolB: POOL_A })), /identity_required/);
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { route: { ...route, mintOut: MINT } })), /identity_incomplete/);
  await assert.rejects(simulateDevnetAtomicRoute(args(mock.fetchImpl, { rpcUrl: 'http://devnet.example' })), /https_required/);
});
