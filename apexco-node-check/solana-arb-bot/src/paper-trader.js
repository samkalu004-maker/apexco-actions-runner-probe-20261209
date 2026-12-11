/**
 * Evidence-gated Solana Devnet simulation ledger.
 *
 * This module never submits transactions. A row is counted only when it carries
 * a verifiable simulateTransaction result with both DEX programs invoked and a
 * WSOL token-account delta reconciled against the simulated RPC fee. Quote spreads and
 * assumed fills are never converted into paper P&L.
 */
const SCHEMA_VERSION = 2;
const MAX_TRADES = 200;
const MAX_SKIPS = 100;
const DEVNET_GENESIS_HASH = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;
const positive = (value) => { const n = finite(value); return n !== null && n > 0 ? n : null; };
const nonNegativeBigInt = (value) => {
  try { const n = BigInt(value); return n >= 0n ? n : null; } catch { return null; }
};
const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);

export class PaperTrader {
  constructor({ workerId, ledgerId = workerId, state = null, startingBalanceUsd = 1000,
    maxTradeUsd = 100, maxQuoteAgeSec = 30, maxDailyLossPct = 2, maxTradesPerDay = 50 } = {}) {
    this.workerId = String(workerId || 'unknown').slice(0, 120);
    this.ledgerId = String(ledgerId || this.workerId).slice(0, 120);
    this.maxTradeUsd = Math.min(100, positive(maxTradeUsd) || 100);
    this.maxQuoteAgeSec = Math.max(1, finite(maxQuoteAgeSec) ?? 30);
    this.maxDailyLossPct = Math.min(10, Math.max(0.1, finite(maxDailyLossPct) ?? 2));
    this.maxTradesPerDay = Math.max(1, Math.floor(finite(maxTradesPerDay) ?? 50));
    // Schema v1 contained synthetic assumed-fill P&L. Never restore it as verified P&L.
    const restored = state?.schemaVersion === SCHEMA_VERSION && state?.ledgerId === this.ledgerId ? state : null;
    const start = positive(restored?.startingBalanceUsd) || positive(startingBalanceUsd) || 1000;
    this.state = restored ? {
      ...restored,
      workerId: this.workerId,
      ledgerId: this.ledgerId,
      progression: restored.progression && Number.isFinite(restored.progression.tierUsd)
        ? { tierUsd: restored.progression.tierUsd, consecutiveAtTier: restored.progression.consecutiveAtTier || 0, completedAt20: restored.progression.completedAt20 || 0 }
        : { tierUsd: 20, consecutiveAtTier: 0, completedAt20: 0 },
      startingBalanceUsd: start,
      balanceUsd: finite(restored.balanceUsd) ?? start,
      realizedPnlUsd: finite(restored.realizedPnlUsd) ?? 0,
      trades: Array.isArray(restored.trades) ? restored.trades.slice(-MAX_TRADES) : [],
      skips: Array.isArray(restored.skips) ? restored.skips.slice(-MAX_SKIPS) : [],
      seen: Array.isArray(restored.seen) ? restored.seen.slice(-1000) : [],
    } : {
      schemaVersion: SCHEMA_VERSION, workerId: this.workerId, ledgerId: this.ledgerId,
      startingBalanceUsd: start, balanceUsd: start, realizedPnlUsd: 0,
      trades: [], skips: [], seen: [],
      progression: { tierUsd: 20, consecutiveAtTier: 0, completedAt20: 0 },
      createdAt: new Date().toISOString(),
    };
  }

  runCycle(opportunities, { observedAt = new Date().toISOString() } = {}) {
    const rows = Array.isArray(opportunities) ? opportunities : [];
    const today = new Date().toISOString().slice(0, 10);
    const dayTrades = this.state.trades.filter((t) => String(t.at || '').slice(0, 10) === today);
    const dailyPnl = dayTrades.reduce((sum, t) => sum + (finite(t.pnlUsd) || 0), 0);
    if (dailyPnl <= -(this.state.startingBalanceUsd * this.maxDailyLossPct / 100)) {
      this._skip('risk_daily_loss_limit');
      return this._rejected('risk_daily_loss_limit');
    }
    if (dayTrades.length >= this.maxTradesPerDay) {
      this._skip('risk_daily_trade_limit');
      return this._rejected('risk_daily_trade_limit');
    }

    let chosen = null;
    for (const row of rows) {
      const reason = this._eligibilityReason(row);
      if (reason) { this._skip(reason, row); continue; }
      chosen = row;
      break;
    }
    if (!chosen) return this._rejected('no_verified_devnet_simulation');

    const sim = chosen.devnetSimulation;
    const fingerprint = [sim.transactionMessageHash, sim.slot, chosen.legA.poolAddress, chosen.legB.poolAddress].join('|');
    if (this.state.seen.includes(fingerprint)) {
      this._skip('duplicate_simulation_evidence', chosen);
      return this._rejected('duplicate_simulation_evidence');
    }

    const requestedUsd = positive(chosen.sizeUsd ?? chosen.notionalUsd);
    const tierUsd = this._currentTierUsd();
    // The simulated transaction must use the exact notional that is booked.
    // Never cap a larger simulation and then book its P&L against a smaller size.
    if (requestedUsd > tierUsd || requestedUsd > this.maxTradeUsd || requestedUsd > this.state.balanceUsd) {
      this._skip('simulation_notional_exceeds_current_tier', chosen);
      return this._rejected('simulation_notional_exceeds_current_tier');
    }
    const notionalUsd = requestedUsd;
    const grossProfit = BigInt(sim.grossWsolProfitLamports);
    const netProfitLamports = BigInt(sim.netProfitLamports);
    const solPriceUsd = positive(sim.solPriceUsd);
    const solPriceMicros = BigInt(Math.round(solPriceUsd * 1_000_000));
    const simulatedPnlMicros = netProfitLamports * solPriceMicros / 1_000_000_000n;
    const pnlUsd = Number(simulatedPnlMicros) / 1_000_000;
    const trade = {
      id: fingerprint,
      at: new Date().toISOString(),
      observedAt,
      chain: 'solana',
      network: 'devnet',
      outcome: 'devnet_transaction_simulated',
      pair: String(chosen.pair || ''),
      buyVenue: String(chosen.buyVenue || ''),
      sellVenue: String(chosen.sellVenue || ''),
      poolA: String(chosen.legA.poolAddress),
      poolB: String(chosen.legB.poolAddress),
      programA: String(chosen.legA.programId),
      programB: String(chosen.legB.programId),
      mintIn: String(chosen.mintIn),
      mintIntermediate: String(chosen.mintIntermediate),
      mintOut: String(chosen.mintOut),
      simulationSlot: sim.slot,
      transactionMessageHash: sim.transactionMessageHash,
      wsolBalanceDeltaLamports: String(BigInt(sim.wsolPostBalanceLamports) - BigInt(sim.wsolPreBalanceLamports)),
      grossWsolProfitLamports: String(grossProfit),
      amountInLamports: String(sim.amountInLamports),
      feeLamports: String(sim.feeLamports),
      netProfitLamports: String(netProfitLamports),
      minimumNetProfitLamports: String(sim.minimumNetProfitLamports),
      solPriceUsd,
      requestedNotionalUsd: requestedUsd,
      paperNotionalUsd: notionalUsd,
      pnlUsd,
      fillModel: 'none_simulation_only',
      pricingModel: 'rpc_wsol_token_balance_delta_minus_transaction_fee',
      liveOrderSent: false,
    };
    this.state.balanceUsd = Number((this.state.balanceUsd + pnlUsd).toFixed(8));
    this.state.realizedPnlUsd = Number((this.state.realizedPnlUsd + pnlUsd).toFixed(8));
    this.state.trades.push(trade);
    this.state.trades = this.state.trades.slice(-MAX_TRADES);
    this.state.seen.push(fingerprint);
    this.state.seen = this.state.seen.slice(-1000);
    this.state.lastCycleAt = new Date().toISOString();
    this._recordTierOutcome({ tierUsd, requestedUsd, notionalUsd, pnlUsd });
    return { accepted: true, reason: 'devnet_simulation_recorded', tradesCreated: 1, trade, summary: this.summary() };
  }

  _eligibilityReason(row) {
    if (!row || row.chain !== 'solana' || row.network !== 'devnet') return 'not_solana_devnet_route';
    if (row.atomicRoute !== true) return 'route_not_proven_atomic';
    if (row.tradeBlocked === true || row.blockedReason) return 'scanner_execution_blocked';
    if (!row.pair || !row.mintIn || !row.mintIntermediate || row.mintIn !== row.mintOut) return 'invalid_round_trip_mint_path';
    if (!row.legA?.poolAddress || !row.legB?.poolAddress || !row.legA?.programId || !row.legB?.programId) return 'incomplete_pool_identity';
    const sim = row.devnetSimulation;
    if (!sim || sim.source !== 'solana_devnet_simulateTransaction' || sim.verified !== true
      || sim.success !== true || sim.atomic !== true || sim.err !== null
      || sim.clusterGenesisHash !== DEVNET_GENESIS_HASH
      || !Number.isSafeInteger(sim.slot) || sim.slot <= 0
      || !isHash(sim.transactionMessageHash)) return 'missing_verified_rpc_simulation';
    if (!Array.isArray(sim.invokedProgramIds)
      || !sim.invokedProgramIds.includes(row.legA.programId)
      || !sim.invokedProgramIds.includes(row.legB.programId)) return 'both_dex_programs_not_proven_invoked';
    const before = nonNegativeBigInt(sim.wsolPreBalanceLamports);
    const after = nonNegativeBigInt(sim.wsolPostBalanceLamports);
    const grossProfit = nonNegativeBigInt(sim.grossWsolProfitLamports);
    const fee = nonNegativeBigInt(sim.feeLamports);
    const profit = nonNegativeBigInt(sim.netProfitLamports);
    const floor = nonNegativeBigInt(sim.minimumNetProfitLamports);
    const price = positive(sim.solPriceUsd);
    const amountInLamports = nonNegativeBigInt(sim.amountInLamports);
    if (before === null || after === null || grossProfit === null || fee === null || profit === null || floor === null || !price
      || amountInLamports === null || amountInLamports === 0n) return 'incomplete_wsol_balance_evidence';
    if (after - before !== grossProfit || grossProfit - fee !== profit || profit <= 0n || profit < floor) return 'wsol_balance_delta_profit_mismatch';
    const age = finite(row.ageSec);
    if (age === null || age < 0 || age > this.maxQuoteAgeSec) return 'stale_or_unmeasured_quote';
    const requestedUsd = positive(row.sizeUsd ?? row.notionalUsd);
    if (!requestedUsd || requestedUsd < 20) return 'invalid_or_below_minimum_notional';
    // The amount simulated on-chain must represent the same USD notional booked
    // in the paper ledger. A scanner-supplied size label alone is insufficient.
    const priceMicros = BigInt(Math.round(price * 1_000_000));
    const simulatedNotionalMicros = amountInLamports * priceMicros / 1_000_000_000n;
    const requestedNotionalMicros = BigInt(Math.round(requestedUsd * 1_000_000));
    const notionalDifference = simulatedNotionalMicros > requestedNotionalMicros
      ? simulatedNotionalMicros - requestedNotionalMicros
      : requestedNotionalMicros - simulatedNotionalMicros;
    if (notionalDifference > 10_000n) return 'simulation_notional_mismatch';
    return null;
  }

  recordFailedSimulation(reason = 'devnet_simulation_failed') {
    this.state.progression.consecutiveAtTier = 0;
    this._skip(String(reason || 'devnet_simulation_failed').slice(0, 120));
    return { accepted: false, reason, tradesCreated: 0, summary: this.summary() };
  }

  _rejected(reason) {
    return { accepted: false, reason, tradesCreated: 0, summary: this.summary() };
  }
  _currentTierUsd() {
    const tier = Number(this.state.progression?.tierUsd);
    return [20, 50, 100].includes(tier) ? tier : 20;
  }
  _recordTierOutcome({ tierUsd, requestedUsd, notionalUsd, pnlUsd }) {
    if (!(pnlUsd > 0 && requestedUsd >= tierUsd && notionalUsd >= tierUsd)) {
      this.state.progression.consecutiveAtTier = 0;
      return;
    }
    this.state.progression.consecutiveAtTier += 1;
    if (tierUsd === 20 && this.state.progression.consecutiveAtTier >= 30) {
      this.state.progression.completedAt20 = 30;
      this.state.progression.tierUsd = 50;
      this.state.progression.consecutiveAtTier = 0;
    } else if (tierUsd === 50 && this.state.progression.consecutiveAtTier >= 100) {
      this.state.progression.tierUsd = 100;
      this.state.progression.consecutiveAtTier = 0;
    }
  }
  _skip(reason, row = null) {
    this.state.skips.push({
      at: new Date().toISOString(), reason,
      pair: row?.pair ? String(row.pair) : null,
    });
    this.state.skips = this.state.skips.slice(-MAX_SKIPS);
    this.state.lastCycleAt = new Date().toISOString();
  }
  summary() {
    return {
      enabled: true, mode: 'devnet_simulation_only',
      workerId: this.workerId, ledgerId: this.ledgerId,
      startingBalanceUsd: this.state.startingBalanceUsd,
      balanceUsd: Number(this.state.balanceUsd.toFixed(8)),
      realizedPnlUsd: Number(this.state.realizedPnlUsd.toFixed(8)),
      tradesRecorded: this.state.trades.length,
      skipsRecorded: this.state.skips.length,
      lastCycleAt: this.state.lastCycleAt || null,
      paperTier: {
        currentNotionalUsd: this._currentTierUsd(),
        consecutiveSuccessfulAtTier: this.state.progression?.consecutiveAtTier || 0,
        requiredForNextTier: this._currentTierUsd() === 20 ? 30 : (this._currentTierUsd() === 50 ? 100 : 0),
        progressionSource: 'verified Solana Devnet simulateTransaction balance evidence only',
      },
      assumptions: { assumedFillRatio: null, simulatedSlippageBps: null, scannerNetBpsUsedForPnl: false },
      safety: { liveOrderSent: false, walletPublicAddressReadOnly: true, walletPrivateKeyAccess: false, exchangeClientAccess: false, signingAccess: false, transfersEnabled: false },
      recentTrades: this.state.trades.slice(-10).reverse(),
      recentSkips: this.state.skips.slice(-10).reverse(),
    };
  }
  exportState() { return JSON.parse(JSON.stringify(this.state)); }
}
