import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperTrader } from '../src/paper-trader.js';

const PROGRAM_A = 'RaydiumProgram111111111111111111111111111';
const PROGRAM_B = 'MeteoraProgram111111111111111111111111111';
const good = (overrides = {}, simOverrides = {}) => ({
  chain: 'solana', network: 'devnet', atomicRoute: true,
  pair: 'SOL/USDC',
  mintIn: 'So11111111111111111111111111111111111111112',
  mintIntermediate: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  mintOut: 'So11111111111111111111111111111111111111112',
  buyVenue: 'raydium', sellVenue: 'meteora',
  sizeUsd: 20, notionalUsd: 20, ageSec: 2,
  legA: { inAmount: '1000000', outAmount: '1010000', poolAddress: 'Pool111111111111111111111111111111111111111', programId: PROGRAM_A },
  legB: { inAmount: '1010000', outAmount: '1005000', poolAddress: 'Pool222222222222222222222222222222222222222', programId: PROGRAM_B },
  devnetSimulation: {
    source: 'solana_devnet_simulateTransaction', verified: true, success: true, atomic: true, err: null,
    clusterGenesisHash: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    slot: 123456, transactionMessageHash: 'a'.repeat(64),
    invokedProgramIds: [PROGRAM_A, PROGRAM_B],
    amountInLamports: '200000000',
    wsolPreBalanceLamports: '1000000000',
    wsolPostBalanceLamports: '1000055000',
    grossWsolProfitLamports: '55000',
    feeLamports: '5000',
    netProfitLamports: '50000',
    minimumNetProfitLamports: '10000',
    solPriceUsd: 100,
    ...simOverrides,
  },
  ...overrides,
});

test('quote spreads and a success-shaped mock flag cannot create a paper fill', () => {
  const paper = new PaperTrader({ workerId: 'mock-evidence' });
  const row = good();
  row.devnetSimulation = { success: true, atomic: true, slot: 123, netProfitLamports: 50000, minimumNetProfitLamports: 1000 };
  const result = paper.runCycle([row]);
  assert.equal(result.accepted, false);
  assert.equal(paper.summary().tradesRecorded, 0);
  assert.equal(paper.summary().balanceUsd, 1000);
});

test('verified Devnet simulation records only balance-delta-derived simulated P&L', () => {
  const paper = new PaperTrader({ workerId: 'verified-simulation', startingBalanceUsd: 1000 });
  const result = paper.runCycle([good()]);
  assert.equal(result.accepted, true);
  assert.equal(result.reason, 'devnet_simulation_recorded');
  assert.equal(result.trade.outcome, 'devnet_transaction_simulated');
  assert.equal(result.trade.netProfitLamports, '50000');
  assert.equal(result.trade.pnlUsd, 0.005);
  assert.equal(result.trade.fillModel, 'none_simulation_only');
  assert.equal(result.trade.liveOrderSent, false);
  assert.equal(result.summary.balanceUsd, 1000.005);
  assert.equal(result.summary.safety.signingAccess, false);
});

test('paper trader rejects altered balance evidence and fee mismatches', () => {
  for (const sim of [
    { wsolPostBalanceLamports: '1000044000' },
    { grossWsolProfitLamports: '54000' },
    { feeLamports: '6000' },
    { netProfitLamports: '49000' },
  ]) {
    const paper = new PaperTrader({ workerId: 'bad-balance-evidence' });
    assert.equal(paper.runCycle([good({}, sim)]).accepted, false);
    assert.equal(paper.summary().tradesRecorded, 0);
  }
});

test('both DEX program invocations, Devnet cluster and atomic status are mandatory', () => {
  const rows = [
    good({}, { invokedProgramIds: [PROGRAM_A] }),
    good({}, { clusterGenesisHash: 'mainnet-genesis' }),
    good({}, { atomic: false }),
    good({}, { err: { InstructionError: [0, 'Custom'] } }),
    good({ network: 'mainnet-beta' }),
    good({ chain: 'ethereum' }),
    good({ atomicRoute: false }),
    good({ mintOut: 'DifferentMint111111111111111111111111111' }),
    good({ legB: null }),
  ];
  for (const row of rows) {
    const paper = new PaperTrader({ workerId: 'identity-gates' });
    assert.equal(paper.runCycle([row]).accepted, false);
    assert.equal(paper.summary().tradesRecorded, 0);
  }
});

test('stale and below-minimum notional simulations are rejected', () => {
  const paper = new PaperTrader({ workerId: 'freshness-gates' });
  assert.equal(paper.runCycle([good({ ageSec: 31 })]).accepted, false);
  assert.equal(paper.runCycle([good({ sizeUsd: 5, notionalUsd: 5 })]).accepted, false);
  assert.equal(paper.summary().tradesRecorded, 0);
});

test('paper trader rejects a simulated SOL amount that does not match the booked USD notional', () => {
  const paper = new PaperTrader({ workerId: 'notional-reconciliation' });
  const result = paper.runCycle([good({}, { amountInLamports: '100000000' })]);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'no_verified_devnet_simulation');
  assert.equal(paper.summary().recentSkips[0].reason, 'simulation_notional_mismatch');
  assert.equal(paper.summary().tradesRecorded, 0);
  assert.equal(paper.summary().balanceUsd, 1000);
});

test('identical simulation evidence is deduplicated', () => {
  const paper = new PaperTrader({ workerId: 'dedupe' });
  assert.equal(paper.runCycle([good()]).accepted, true);
  assert.equal(paper.runCycle([good()]).reason, 'duplicate_simulation_evidence');
  assert.equal(paper.summary().tradesRecorded, 1);
});

test('trade-size progression counts only positive verified simulations', () => {
  const paper = new PaperTrader({ workerId: 'progression', maxTradesPerDay: 150 });
  for (let i = 0; i < 30; i += 1) {
    const hash = i.toString(16).padStart(64, '0');
    const row = good({}, { transactionMessageHash: hash, slot: 200000 + i });
    assert.equal(paper.runCycle([row]).accepted, true);
  }
  assert.equal(paper.summary().paperTier.currentNotionalUsd, 50);
  for (let i = 0; i < 100; i += 1) {
    const hash = (i + 30).toString(16).padStart(64, '0');
    const row = good({ sizeUsd: 50, notionalUsd: 50 }, { amountInLamports: '500000000', transactionMessageHash: hash, slot: 300000 + i });
    assert.equal(paper.runCycle([row]).accepted, true);
  }
  assert.equal(paper.summary().paperTier.currentNotionalUsd, 100);
});

test('legacy schema-v1 synthetic ledger is not restored as verified P&L', () => {
  const legacy = {
    schemaVersion: 1, ledgerId: 'legacy', startingBalanceUsd: 1000,
    balanceUsd: 1200, realizedPnlUsd: 200, trades: [{ pnlUsd: 200 }],
  };
  const paper = new PaperTrader({ workerId: 'legacy', ledgerId: 'legacy', state: legacy });
  assert.equal(paper.summary().balanceUsd, 1000);
  assert.equal(paper.summary().realizedPnlUsd, 0);
  assert.equal(paper.summary().tradesRecorded, 0);
});

test('failed Devnet simulation resets consecutive qualifying progress', () => {
  const trader = new PaperTrader({ workerId: 'worker-fail', ledgerId: 'ledger-fail' });
  assert.equal(trader.runCycle([good({}, { transactionMessageHash: 'b'.repeat(64) })]).accepted, true);
  assert.equal(trader.runCycle([good({}, { transactionMessageHash: 'c'.repeat(64), slot: 123457 })]).accepted, true);
  assert.equal(trader.summary().paperTier.consecutiveSuccessfulAtTier, 2);
  trader.recordFailedSimulation('pump_swap_cpi_failed');
  assert.equal(trader.summary().paperTier.consecutiveSuccessfulAtTier, 0);
  assert.equal(trader.summary().recentSkips[0].reason, 'pump_swap_cpi_failed');
});

test('verified simulation ledger survives a worker replacement', () => {
  const first = new PaperTrader({ workerId: 'worker-a', ledgerId: 'shared-ledger' });
  first.runCycle([good()]);
  const restored = new PaperTrader({ workerId: 'worker-b', ledgerId: 'shared-ledger', state: first.exportState() });
  assert.equal(restored.summary().tradesRecorded, 1);
  assert.equal(restored.summary().balanceUsd, first.summary().balanceUsd);
  assert.equal(restored.exportState().workerId, 'worker-b');
  assert.equal(restored.exportState().ledgerId, 'shared-ledger');
});

test('paper trader rejects a larger simulation instead of booking its P&L at a smaller capped size', () => {
  const paper = new PaperTrader({ workerId: 'no-size-mismatch' });
  const result = paper.runCycle([good({ sizeUsd: 50, notionalUsd: 50 }, { amountInLamports: '500000000' })]);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'simulation_notional_exceeds_current_tier');
  assert.equal(paper.summary().balanceUsd, 1000);
  assert.equal(paper.summary().tradesRecorded, 0);
});
