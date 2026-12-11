import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { queueSupabaseState } from './supabase-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Bot memory: a persistent, self-comparing trade ledger.
 *
 * Every executed trade is recorded with its expectations (quoted bps, size,
 * venues) AND its realized result (on-chain SOL delta). From this the bot
 * learns, across restarts:
 *
 *  - calibration: realized bps vs quoted bps per pair -> `slipFactor` per pair
 *    (future expectations are scaled down by historical shortfall);
 *  - venue performance: which (sell) venues have historically returned more
 *    of what was promised -> recovery routes try the best ones first;
 *  - loss streaks: N consecutive losing trades on a pair pauses it, giving
 *    the market time to normalize;
 *  - compounding: the per-trade size grows with realized bankroll growth.
 *
 * Ledger is capped (default 500) and saved atomically (tmp + rename).
 */
export class TradeMemory {
  constructor({ filePath, maxEntries = 500 } = {}) {
    // Overridable so sandboxed tools and multi-instance deployments can keep
    // separate ledgers (MEMORY_FILE env var, set by the launcher). Each bot
    // instance learns from its own trades only.
    this.filePath = filePath ?? process.env.MEMORY_FILE ?? path.join(__dirname, '..', 'memory.json');
    this.maxEntries = maxEntries;
    this.ledger = [];        // [{ at, pair, netBps, sizeUsd, realizedSol, realizedBps, slip, venues... }]
    this.pairMeta = {};      // pairId -> { lossStreak, wins, losses, sumSlip, n }
    this.venueMeta = {};     // sellVenue -> { wins, losses, sumSlip, n }
    this.meta = {};          // free-form persisted settings (e.g. protection overrides)
    this._load();
  }

  _load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.ledger = Array.isArray(j.ledger) ? j.ledger.slice(-this.maxEntries) : [];
      this.pairMeta = j.pairMeta ?? {};
      this.venueMeta = j.venueMeta ?? {};
      this.meta = j.meta ?? {};
    } catch { /* first run */ }
  }

  save() {
    const snapshot = {
      savedAt: new Date().toISOString(),
      ledger: this.ledger.slice(-this.maxEntries),
      pairMeta: this.pairMeta,
      venueMeta: this.venueMeta,
      meta: this.meta,
    };
    try {
      const tmp = this.filePath + '.tmp';
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(snapshot));
      fs.renameSync(tmp, this.filePath);
    } catch { /* best effort local copy; Supabase remains a second durable copy */ }
    queueSupabaseState('memory', snapshot);
  }

  /**
   * Record a finished trade.
   * @param {object} t { pair, buyVenue, sellVenue, netBps, sizeUsd, realizedSol|null, solPrice, halfCompleted }
   */
  record(t) {
    const solPrice = t.solPrice ?? 160;
    let realizedBps = null;
    let slip = null;
    if (t.realizedSol !== null && t.realizedSol !== undefined && t.sizeUsd > 0) {
      realizedBps = (t.realizedSol * solPrice / t.sizeUsd) * 10_000;
      // How much of the promised edge survived reality (can exceed 1 on windfalls).
      slip = t.netBps !== 0 ? realizedBps / t.netBps : realizedBps;
    }
    const entry = {
      at: new Date().toISOString(),
      pair: t.pair,
      buyVenue: t.buyVenue ?? null,
      sellVenue: t.sellVenue ?? null,
      netBps: t.netBps ?? null,          // quoted expectation
      sizeUsd: t.sizeUsd ?? null,
      realizedSol: t.realizedSol ?? null,
      realizedBps,
      slip,
      halfCompleted: !!t.halfCompleted,
    };
    this.ledger.push(entry);
    if (this.ledger.length > this.maxEntries) this.ledger.splice(0, this.ledger.length - this.maxEntries);

    const win = realizedBps !== null && realizedBps > 0;
    if (realizedBps !== null) {
      const pm = (this.pairMeta[t.pair] ??= { wins: 0, losses: 0, sumSlip: 0, n: 0, lossStreak: 0, pausedUntil: 0 });
      pm.n++;
      // Calibration must reflect how much of the PROMISED edge survived —
      // including trades entered at a negative quote (the old version summed
      // raw slip there, so a −28 bps entry that realized −26 bps looked like
      // +1.42× outperformance and poisoned the pair's calibration forever).
      // Signed slip: negative when the trade under-delivered (or lost),
      // positive only when it matched or beat the promise.
      const signedSlip = (t.netBps > 0 ? slip : (realizedBps > 0 ? Math.min(slip, 1) : -Math.abs(slip)));
      pm.sumSlip += signedSlip;
      if (win) { pm.wins++; pm.lossStreak = 0; }
      else { pm.losses++; pm.lossStreak++; }
      if (t.sellVenue) {
        const vm = (this.venueMeta[t.sellVenue] ??= { wins: 0, losses: 0, sumSlip: 0, n: 0 });
        vm.n++; vm.sumSlip += signedSlip;
        if (win) vm.wins++; else vm.losses++;
      }
    }
    this.save();
    return entry;
  }

  /** Pairs currently paused by the loss-streak breaker. */
  pausedPairs() {
    const now = Date.now();
    const out = [];
    for (const [pair, m] of Object.entries(this.pairMeta)) {
      if ((m.pausedUntil ?? 0) > now) out.push({ pair, until: m.pausedUntil, lossStreak: m.lossStreak });
    }
    return out;
  }

  // ------------------------------------------------------------------
  // Windowed protections (ported from Freqtrade's protections module):
  // - WindowedStoplossGuard: N losses in a rolling window -> lock
  // - MaxDrawdown: peak-to-trough drawdown of realized P&L -> lock
  // - LowProfitPairs: summed realized bps in window below floor -> lock
  // Unlike the streak breaker, windows do NOT reset on a lucky win, and the
  // global (all-pairs) views catch slow bleeds spread across many pairs —
  // exactly the 0W/5L-across-4-pairs pattern this bot's ledger showed.
  // ------------------------------------------------------------------

  /**
   * Freqtrade "StoplossGuard" semantics (per-pair or global).
   * @returns {null|{count:number, until:number}} lock if >= tradeLimit losses
   *   completed within the last lookbackMin minutes.
   */
  windowedLosses(pair /* null = global */, { lookbackMin = 240, tradeLimit = 4, stopMin = 60 } = {}) {
    const cutoff = Date.now() - lookbackMin * 60_000;
    const losses = this.ledger.filter((e) =>
      e.at && new Date(e.at).getTime() >= cutoff
      && e.realizedBps !== null && e.realizedBps <= 0
      && (pair === null || e.pair === pair));
    if (losses.length < tradeLimit) return null;
    const until = Date.now() + stopMin * 60_000;
    return { count: losses.length, until };
  }

  /**
   * Freqtrade "MaxDrawdown" (equity mode) on realized SOL P&L, in USD.
   * Trades in the window, chronological, cumulative realized profit (USD);
   * drawdown = peak-to-trough of that curve, floor = the starting bankroll.
   * @returns {null|{drawdown:number, until:number}} lock if drawdown >= maxDrawdown.
   */
  maxDrawdown({ lookbackMin = 1440, maxDrawdownUsd = 5, stopMin = 120, solPrice = 160 } = {}) {
    const cutoff = Date.now() - lookbackMin * 60_000;
    const inWin = this.ledger
      .filter((e) => e.at && new Date(e.at).getTime() >= cutoff && e.realizedBps !== null)
      .sort((a, b) => new Date(a.at) - new Date(b.at));
    if (!inWin.length) return null;
    let peak = 0, trough = 0, cum = 0, maxDd = 0;
    for (const e of inWin) {
      const realizedSol = e.realizedSol ?? (e.realizedBps / 10_000) * (e.sizeUsd ?? 0) / solPrice;
      cum += realizedSol * solPrice;
      if (cum > peak) { peak = cum; trough = cum; }
      if (cum < trough) trough = cum;
      maxDd = Math.max(maxDd, peak - trough);
    }
    // Trade-off guard: start the curve at the worst point of the window so a
    // bot that began losing immediately is still protected from trade #1.
    maxDd = Math.max(maxDd, Math.abs(Math.min(0, cum)));
    if (maxDd < maxDrawdownUsd) return null;
    return { drawdown: Number(maxDd.toFixed(4)), until: Date.now() + stopMin * 60_000 };
  }

  /**
   * Freqtrade "LowProfitPairs": summed realized bps for a pair in the window.
   * Needs >= tradeLimit realized trades; locks when the sum is below floor.
   * @returns {null|{sumBps:number, until:number}}
   */
  lowProfit(pair, { lookbackMin = 360, tradeLimit = 3, requiredBps = 0, stopMin = 90 } = {}) {
    const cutoff = Date.now() - lookbackMin * 60_000;
    const inWin = this.ledger.filter((e) =>
      e.pair === pair && e.at && new Date(e.at).getTime() >= cutoff
      && e.realizedBps !== null);
    if (inWin.length < tradeLimit) return null;
    const sumBps = inWin.reduce((s, e) => s + (e.realizedBps ?? 0), 0);
    if (sumBps >= requiredBps) return null;
    return { sumBps: Number(sumBps.toFixed(1)), until: Date.now() + stopMin * 60_000 };
  }

  /**
   * Adaptive per-pair minimum profit (bps): the global/per-pair floor raised
   * by that pair's historical shortfall between promised and realized edge.
   * A pair that realizes only 60% of what it quotes must promise ~1.67x the
   * floor; a pair that loses outright must promise 4x (capped).
   */
  adaptiveMinBps(pair, baseMinBps) {
    const m = this.pairMeta[pair];
    if (!m || m.n < 5) return baseMinBps;
    const avgSlip = m.sumSlip / m.n;
    if (!Number.isFinite(avgSlip)) return baseMinBps;
    // Under-deliverers — realizing less than 25% of the promise, or losing
    // outright (negative slip) — must promise 4x the base floor before the
    // bot risks money on them again. (The loss breaker pauses them first;
    // this keeps the bar high after the pause expires.)
    const eff = Math.max(Math.min(avgSlip, 0.95), 0.25);
    return Math.min(baseMinBps / eff, baseMinBps * 4);
  }

  /** Sell venues ranked by historical realized/quoted performance (best first). */
  rankVenues(venues) {
    const score = (v) => {
      const m = this.venueMeta[v];
      if (!m || m.n < 3) return 0; // unknown -> neutral, keep original order
      return (m.wins - m.losses) / m.n + (m.sumSlip / m.n) * 0.5;
    };
    return [...venues].sort((a, b) => score(b) - score(a));
  }

  /**
   * Compounding factor for trade sizing: 1 + growth share of realized profit.
   * `bankrollUsd` is the CURRENT total bankroll; `baseUsd` the configured
   * starting size. As realized profit grows the bankroll, sizes grow with it;
   * realized losses shrink them automatically. Realized-only: expectations
   * never compound.
   */
  compoundFactor(bankrollUsd, baseUsd) {
    if (!baseUsd || baseUsd <= 0) return 1;
    const f = bankrollUsd / baseUsd;
    return Math.max(0.2, Math.min(f, 3)); // shrink to 20%, grow to 3x max
  }

  /** Aggregate stats for the dashboard. */
  /** Free-form persisted settings (survive restarts). */
  getMeta(key, fallback = null) { return this.meta?.[key] ?? fallback; }
  setMeta(key, value) { (this.meta ??= {})[key] = value; this.save(); }

  stats() {
    const done = this.ledger.filter((e) => e.realizedBps !== null);
    const wins = done.filter((e) => e.realizedBps > 0);
    const sumReal = done.reduce((s, e) => s + e.realizedBps, 0);
    const sumQuote = done.reduce((s, e) => s + (e.netBps ?? 0), 0);
    // Reporting in AMOUNTS, not bps: realized P&L is measured in SOL by
    // construction (the wallet delta), and the average notional is what the
    // per-trade figures were earned on. Both are what the dashboard shows.
    const withSol = done.filter((e) => Number.isFinite(e.realizedSol));
    const avgRealizedSol = withSol.length ? withSol.reduce((s, e) => s + e.realizedSol, 0) / withSol.length : null;
    const sized = done.filter((e) => Number.isFinite(e.sizeUsd));
    const avgQuotedUsd = sized.length ? sized.reduce((s, e) => s + e.sizeUsd, 0) / sized.length : null;
    return {
      avgRealizedSol,
      avgQuotedUsd,
      totalRealizedSol: withSol.length ? withSol.reduce((s, e) => s + e.realizedSol, 0) : 0,
      trades: done.length,
      wins: wins.length,
      losses: done.length - wins.length,
      winRate: done.length ? wins.length / done.length : null,
      avgRealizedBps: done.length ? sumReal / done.length : null,
      avgQuotedBps: done.length ? sumQuote / done.length : null,
      calibration: sumQuote !== 0 ? sumReal / sumQuote : null, // realized/quoted
      pairs: Object.fromEntries(Object.entries(this.pairMeta).map(([k, m]) => [k, {
        n: m.n, wins: m.wins, losses: m.losses, lossStreak: m.lossStreak,
        avgSlip: m.n ? m.sumSlip / m.n : null, pausedUntil: m.pausedUntil ?? 0,
      }])),
      windowed: {
        stoplossGuard: this.windowedLosses(null),
        maxDrawdown: this.maxDrawdown(),
        lowProfitPairs: Object.fromEntries(Object.keys(this.pairMeta)
          .map((p) => [p, this.lowProfit(p)]).filter(([, v]) => v)) },
      venues: Object.fromEntries(Object.entries(this.venueMeta).map(([k, m]) => [k, {
        n: m.n, wins: m.wins, losses: m.losses, avgSlip: m.n ? m.sumSlip / m.n : null,
      }])),
      paused: this.pausedPairs(),
    };
  }
}
