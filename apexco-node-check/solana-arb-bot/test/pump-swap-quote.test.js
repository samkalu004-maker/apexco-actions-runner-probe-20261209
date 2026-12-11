import test from 'node:test';
import assert from 'node:assert/strict';
import { encode as encodeBase58 } from '../src/bs58.js';
import { derivePumpPoolAuthority } from '../src/solana-pda.js';
import {
  decodePumpFeeConfig,
  decodePumpSwapGlobalConfig,
  quotePumpSwapRoundTrip,
  PUMP_FEES_CONFIG_DISCRIMINATOR,
  PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR,
} from '../src/pump-swap-quote.js';

const WSOL = 'So11111111111111111111111111111111111111112';
const key = (byte) => encodeBase58(Buffer.alloc(32, byte));
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const u128 = (value) => { const n = BigInt(value); const b = Buffer.alloc(16); b.writeBigUInt64LE(n & ((1n << 64n) - 1n), 0); b.writeBigUInt64LE(n >> 64n, 8); return b; };
const fees = (lp, protocol, creator) => Buffer.concat([u64(lp), u64(protocol), u64(creator)]);
function globalConfigData() {
  const data = Buffer.alloc(949);
  Buffer.from(PUMP_SWAP_GLOBAL_CONFIG_DISCRIMINATOR).copy(data, 0);
  u64(20).copy(data, 40);
  u64(5).copy(data, 48);
  u64(10).copy(data, 313);
  data[939] = 0;
  u64(0).copy(data, 941);
  return data;
}
function feeConfigData() {
  const tiers = [
    [0n, fees(20, 5, 10)],
    [1_000_000_000_000n, fees(10, 3, 5)],
  ];
  const parts = [
    Buffer.from(PUMP_FEES_CONFIG_DISCRIMINATOR),
    Buffer.from([255]),
    Buffer.alloc(32, 2),
    fees(30, 10, 20),
    Buffer.from([2, 0, 0, 0]),
  ];
  for (const [threshold, tierFees] of tiers) parts.push(u128(threshold), tierFees);
  parts.push(Buffer.from([0, 0, 0, 0]), fees(0, 0, 0));
  return Buffer.concat(parts);
}
function pool(poolAddress, baseMint, reserveA, reserveB, overrides = {}) {
  return {
    chain: 'solana', network: 'devnet', protocol: 'pumpSwap', venue: 'pump_swap',
    poolAddress, programId: 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA',
    mintA: baseMint, mintB: WSOL, creator: derivePumpPoolAuthority(baseMint).address,
    coinCreator: key(7), reserveA: String(reserveA), reserveB: String(reserveB),
    mintASupplyRaw: '1000000000000', virtualQuoteReservesRaw: '0',
    protocolFeesRaw: '1000', creatorFeesRaw: '500', creatorFeeBps: '0',
    mayhemMode: false, cashbackCoin: false, holderReward: false,
    status: 'pool_vault_mint_balance_validated', vaultsValidated: true,
    mintsValidated: true, executionTokenStandardSupported: true, vaultAuthorityValidated: true,
    ...overrides,
  };
}

test('decodes PumpSwap GlobalConfig and Pump Fees tier accounts', () => {
  const global = decodePumpSwapGlobalConfig(globalConfigData());
  assert.equal(global.lpFeeBasisPoints, 20n);
  assert.equal(global.protocolFeeBasisPoints, 5n);
  assert.equal(global.coinCreatorFeeBasisPoints, 10n);
  assert.equal(global.creatorFeeConfigurable, false);
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  assert.equal(feeConfig.flatFees.lpFeeBps, 30n);
  assert.equal(feeConfig.feeTiers.length, 2);
  assert.equal(feeConfig.feeTiers[1].marketCapLamportsThreshold, 1_000_000_000_000n);
  assert.equal(feeConfig.feeTiers[1].fees.protocolFeeBps, 3n);
  assert.equal(feeConfig.stableFeeTiers.length, 0);
});

test('quotes a fee-tiered PumpSwap SOL round trip with dynamic creator fees', () => {
  const baseMint = key(5);
  const globalConfig = decodePumpSwapGlobalConfig(globalConfigData());
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  const result = quotePumpSwapRoundTrip({
    buyPool: pool(key(10), baseMint, 1_000_000_000, 1_000_000_000),
    sellPool: pool(key(11), baseMint, 1_000_000_000, 1_100_000_000),
    amountInLamports: 10_000_000n,
    globalConfig, feeConfig, slippageBps: 50,
  });
  assert.ok(BigInt(result.intermediateOutRaw) > 0n);
  assert.ok(BigInt(result.returnLamports) > 10_000_000n);
  assert.ok(BigInt(result.netProfitLamports) > 0n);
  assert.equal(result.buy.fees.lpFeeBps, '10');
  assert.equal(result.buy.fees.protocolFeeBps, '3');
  assert.equal(result.buy.fees.creatorFeeBps, '5');
  assert.equal(result.executable, false);
  assert.equal(result.atomicRoute, false);
});

test('permissionless PumpSwap pools use flat fees instead of canonical Pump fee tiers', () => {
  const baseMint = key(8);
  const globalConfig = decodePumpSwapGlobalConfig(globalConfigData());
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  const result = quotePumpSwapRoundTrip({
    buyPool: pool(key(12), baseMint, 1_000_000_000, 1_000_000_000, { creator: key(9) }),
    sellPool: pool(key(13), baseMint, 1_000_000_000, 1_100_000_000, { creator: key(9) }),
    amountInLamports: 10_000_000n,
    globalConfig, feeConfig,
  });
  assert.equal(result.buy.fees.lpFeeBps, '30');
  assert.equal(result.buy.fees.protocolFeeBps, '10');
});

test('quote respects signed virtual reserves and accumulated fee buckets', () => {
  const baseMint = key(10);
  const globalConfig = decodePumpSwapGlobalConfig(globalConfigData());
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  const result = quotePumpSwapRoundTrip({
    buyPool: pool(key(14), baseMint, 1_000_000_000, 1_000_000_000, { virtualQuoteReservesRaw: '-1000000' }),
    sellPool: pool(key(15), baseMint, 1_000_000_000, 1_100_000_000, { virtualQuoteReservesRaw: '2000000', protocolFeesRaw: '500000', creatorFeesRaw: '250000' }),
    amountInLamports: 10_000_000n,
    globalConfig, feeConfig,
  });
  assert.equal(result.buy.effectiveQuoteReserveRaw, '999000000');
  assert.equal(result.sell.effectiveQuoteReserveRaw, '1102000000');
  assert.ok(BigInt(result.netProfitLamports) > 0n);
});

test('rejects holder-reward pools until their additional fees are modeled', () => {
  const baseMint = key(31);
  const globalConfig = decodePumpSwapGlobalConfig(globalConfigData());
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  assert.throws(() => quotePumpSwapRoundTrip({
    buyPool: pool(key(32), baseMint, 1_000_000_000, 1_000_000_000, { holderReward: true }),
    sellPool: pool(key(33), baseMint, 1_000_000_000, 1_100_000_000),
    amountInLamports: 10_000_000n, globalConfig, feeConfig,
  }), /pumpswap_pool_not_quote_eligible/);
});

test('rejects mismatched pools, unsupported token standards and malformed fee data', () => {
  const baseMint = key(15);
  const globalConfig = decodePumpSwapGlobalConfig(globalConfigData());
  const feeConfig = decodePumpFeeConfig(feeConfigData());
  assert.throws(() => quotePumpSwapRoundTrip({
    buyPool: pool(key(16), baseMint, 1_000_000_000, 1_000_000_000),
    sellPool: pool(key(16), baseMint, 1_000_000_000, 1_100_000_000),
    amountInLamports: 10_000_000n, globalConfig, feeConfig,
  }), /pumpswap_pool_pair_mismatch/);
  assert.throws(() => quotePumpSwapRoundTrip({
    buyPool: pool(key(17), baseMint, 1_000_000_000, 1_000_000_000, { cashbackCoin: true }),
    sellPool: pool(key(18), baseMint, 1_000_000_000, 1_100_000_000),
    amountInLamports: 10_000_000n, globalConfig, feeConfig,
  }), /pumpswap_pool_not_quote_eligible/);
  assert.throws(() => decodePumpFeeConfig(Buffer.alloc(20)), /invalid_pump_fee_config/);
});
