import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { encode as encodeBase58 } from '../src/bs58.js';
import {
  verifyTopLevelRaydiumClmmInstructions,
  verifyRaydiumClmmInnerInstructions,
  RAYDIUM_CLMM_PROGRAM_ID,
} from '../src/devnet-simulation.js';

const GUARD = 'ApexcoGuardProgram111111111111111111111111111';
const WALLET = 'Wallet111111111111111111111111111111111111';
const WSOL_ATA = 'WsolAta111111111111111111111111111111111111';
const INTERMEDIATE_ATA = 'TokenAta11111111111111111111111111111111111';
const POOL_A = 'PoolA11111111111111111111111111111111111111';
const POOL_B = 'PoolB11111111111111111111111111111111111111';
const RAYDIUM = RAYDIUM_CLMM_PROGRAM_ID;
const SYSTEM = '11111111111111111111111111111111';
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const COMPUTE = 'ComputeBudget111111111111111111111111111111';
const key = (n) => 'Account' + String(n).padStart(3, '0') + '111111111111111111111111111111';
const accounts = [
  WALLET, WSOL_ATA, INTERMEDIATE_ATA, 'WsolMint11111111111111111111111111111111111',
  'MintIntermediate1111111111111111111111111111',
  POOL_A, 'ConfigA11111111111111111111111111111111111',
  'ObserveA1111111111111111111111111111111111',
  'BaseVaultA111111111111111111111111111111111',
  'InterVaultA11111111111111111111111111111111',
  POOL_B, 'ConfigB11111111111111111111111111111111111',
  'ObserveB1111111111111111111111111111111111',
  'BaseVaultB111111111111111111111111111111111',
  'InterVaultB11111111111111111111111111111111',
  TOKEN, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr', RAYDIUM,
  'BitmapA11111111111111111111111111111111111',
  'TickA1111111111111111111111111111111111111',
  'BitmapB11111111111111111111111111111111111',
  'TickB1111111111111111111111111111111111111',
];
const route = {
  walletAddress: WALLET, wsolTokenAccount: WSOL_ATA, intermediateTokenAccount: INTERMEDIATE_ATA,
  minimumNetProfitLamports: '5',
};
const guardDisc = createHash('sha256').update('global:guarded_raydium_clmm_round_trip').digest().subarray(0, 8);
function guardData() {
  const data = Buffer.alloc(97);
  guardDisc.copy(data);
  data.writeBigUInt64LE(100n, 8);
  data.writeBigUInt64LE(70n, 16);
  data.writeBigUInt64LE(90n, 24);
  data.writeUInt8(2, 64);
  data.writeBigUInt64LE(5n, 65);
  data.writeBigUInt64LE(10000n, 73);
  return data;
}
function topLevelFixture() {
  const transfer = Buffer.alloc(12);
  transfer.writeUInt32LE(2, 0);
  transfer.writeBigUInt64LE(100n, 4);
  return {
    instructions: [
      { programId: SYSTEM, accounts: [WALLET, WSOL_ATA], dataBase64: transfer.toString('base64') },
      { programId: TOKEN, accounts: [WSOL_ATA], dataBase64: Buffer.from([17]).toString('base64') },
      { programId: GUARD, accounts: [...accounts], dataBase64: guardData().toString('base64') },
    ],
    programIds: [SYSTEM, TOKEN, GUARD],
  };
}
function swapData(amount, minimum) {
  const data = Buffer.alloc(41);
  data.set([43, 4, 237, 11, 26, 201, 30, 98]);
  data.writeBigUInt64LE(amount, 8);
  data.writeBigUInt64LE(minimum, 16);
  data[40] = 1;
  return encodeBase58(data);
}
function expectedCpis() {
  const first = [
    accounts[0], accounts[6], accounts[5], accounts[1], accounts[2],
    accounts[8], accounts[9], accounts[7], accounts[15], accounts[16],
    accounts[17], accounts[3], accounts[4], accounts[19], accounts[20],
  ];
  const second = [
    accounts[0], accounts[11], accounts[10], accounts[2], accounts[1],
    accounts[14], accounts[13], accounts[12], accounts[15], accounts[16],
    accounts[17], accounts[4], accounts[3], accounts[21], accounts[22],
  ];
  return [
    { programId: RAYDIUM, accounts: first, data: swapData(100n, 70n) },
    { programId: RAYDIUM, accounts: second, data: swapData(80n, 90n) },
  ];
}

test('validates CLMM guard layout and separate remaining-account groups', () => {
  const fixture = topLevelFixture();
  const trace = verifyTopLevelRaydiumClmmInstructions(
    fixture.instructions, fixture.programIds, GUARD, route, 100n, POOL_A, POOL_B, RAYDIUM,
  );
  assert.equal(trace.firstCount, 2);
  assert.equal(trace.instruction.accounts.length, 23);
});

test('rejects malformed CLMM remaining-account group boundaries', () => {
  const fixture = topLevelFixture();
  fixture.instructions[2].accounts.splice(-2);
  assert.throws(() => verifyTopLevelRaydiumClmmInstructions(
    fixture.instructions, fixture.programIds, GUARD, route, 100n, POOL_A, POOL_B, RAYDIUM,
  ), /remaining_account_groups_invalid/);
});

test('verifies two exact SwapV2 CPIs and independent pool account groups', () => {
  const guard = guardData();
  const result = verifyRaydiumClmmInnerInstructions(
    [{ index: 2, instructions: expectedCpis() }], RAYDIUM,
    { guardInstructionIndex: 2, guardAccounts: accounts, guardData: guard,
      amountInLamports: 100n, intermediateReceivedRaw: 80n },
  );
  assert.deepEqual(result, [RAYDIUM, RAYDIUM]);
});

test('rejects a pool A tick array reused in pool B and altered CPI amount', () => {
  const guard = guardData();
  const reused = expectedCpis();
  reused[1].accounts[14] = accounts[20];
  assert.throws(() => verifyRaydiumClmmInnerInstructions(
    [{ index: 2, instructions: reused }], RAYDIUM,
    { guardInstructionIndex: 2, guardAccounts: accounts, guardData: guard,
      amountInLamports: 100n, intermediateReceivedRaw: 80n },
  ), /account_order_or_identity_mismatch/);
  const altered = expectedCpis();
  altered[1].data = swapData(79n, 90n);
  assert.throws(() => verifyRaydiumClmmInnerInstructions(
    [{ index: 2, instructions: altered }], RAYDIUM,
    { guardInstructionIndex: 2, guardAccounts: accounts, guardData: guard,
      amountInLamports: 100n, intermediateReceivedRaw: 80n },
  ), /data_or_amount_mismatch/);
});

test('rejects CLMM CPIs attached to a different top-level instruction', () => {
  assert.throws(() => verifyRaydiumClmmInnerInstructions(
    [{ index: 1, instructions: expectedCpis() }], RAYDIUM,
    { guardInstructionIndex: 2, guardAccounts: accounts, guardData: guardData(),
      amountInLamports: 100n, intermediateReceivedRaw: 80n },
  ), /not_scoped_to_atomic_guard/);
});
