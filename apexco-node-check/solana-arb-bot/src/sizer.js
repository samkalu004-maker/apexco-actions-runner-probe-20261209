import { toRawAmount } from './utils.js';
import { MINTS } from './config.js';
import { Scanner } from './scanner.js';

/**
 * Round-trip size planner.
 *
 * WHY THIS EXISTS
 * A DEX round trip has two kinds of cost, and they pull in OPPOSITE directions:
 *
 *  1. FIXED cost — both legs pay a priority fee. It does not care how big the
 *     trade is, so as a fraction of notional it falls as size rises
 *     (`priorityBps = fixedUsd / size`). At ~$0.007 per round trip that is
 *     ~14 bps on a $5 trade but only ~1.4 bps on a $50 trade.
 *  2. GROWING cost — price impact. Every extra dollar walks the pool further,
 *     and Jupiter's quote already includes that impact, so `grossBps` measured
 *     at size does the reporting for us: it shrinks as size rises.
 *
 * So "make the PnL positive" is not a threshold question, it is a SIZE
 * question: there is a break-even size below which fixed costs eat the spread,
 * and a peak size above which impact does. The right answer is measured, not
 * assumed — this module quotes the actual round trip at each rung of a USD
 * ladder and picks the size that maximises profit while still clearing the
 * pair's floor.
 */

/**
 * Default USD ladder. Coarse on purpose: each rung costs 2 Jupiter quotes, and
 * a keyless client (26 req/min) spends ~28s on a 6-rung plan. The gap between
 * rungs is not a precision problem — `breakEvenUsd` solves the crossing
 * between two measured rungs instead of just reporting the nearest one.
 */
export const DEFAULT_LADDER_USD = [20, 30, 50, 75, 100];

/** Hard ceiling on rungs per plan (each rung = 2 quote calls). */
export const MAX_RUNGS = 7;

/**
 * Fixed cost of one round trip in USD: both legs pay a priority fee.
 * Fees do not scale with size — that is the whole point of tracking them
 * separately from the spread.
 */
export function fixedCostUsd({ estPriorityFeeLamports = 30_000, solPriceUsd = 160, legs = 2, jitoTipLamports = 0 } = {}) {
  // The atomic path embeds a Jito tip in EACH leg, so it is a per-leg fee like
  // the priority fee — the size planner must charge it or it will suggest a
  // size whose "profit" is a rounding artifact of an undercounted fee.
  return ((estPriorityFeeLamports + Math.max(0, Number(jitoTipLamports) || 0)) / 1e9) * legs * solPriceUsd;
}

/**
 * Economics of ONE size rung.
 *
 * `grossBps` must be MEASURED at that size (it already contains pool fees and
 * that size's price impact). Everything else is derived:
 *
 *   netBps    = grossBps − bufferBps − priorityBps
 *   profitUsd = netBps/10000 × sizeUsd        (equal to size×(gross−buffer)/1e4 − fixedUsd)
 */
export function rungEconomics({ sizeUsd, grossBps, bufferBps = 8, fixedUsd = 0 }) {
  const priorityBps = sizeUsd > 0 ? (fixedUsd / sizeUsd) * 10_000 : Infinity;
  const netBps = grossBps - bufferBps - priorityBps;
  const profitUsd = (netBps / 10_000) * sizeUsd;
  return {
    sizeUsd,
    grossBps,
    bufferBps,
    priorityBps,
    costBps: bufferBps + priorityBps,
    netBps,
    profitUsd,
  };
}

/**
 * Solve netBps(size) = target between two measured rungs.
 *
 * Straight-line interpolation would be wrong here: between rungs the fixed fee
 * behaves as 1/size while the spread is roughly linear, so the curve is convex
 * and linear interpolation OVERESTIMATES the size you need (a $10 break-even
 * reported as $17.5 in the tests). We therefore model gross as linear between
 * the two measured rungs and bisect the real relation. No quotes are spent.
 */
function solveCrossing(lo, hi, targetBps) {
  const fixedUsd = (lo.priorityBps * lo.sizeUsd) / 10_000; // same fee at both rungs
  const span = hi.sizeUsd - lo.sizeUsd;
  const net = (size) => {
    const t = span > 0 ? (size - lo.sizeUsd) / span : 0;
    const gross = lo.grossBps + t * (hi.grossBps - lo.grossBps);
    return gross - lo.bufferBps - (fixedUsd / size) * 10_000;
  };
  let a = lo.sizeUsd;
  let b = hi.sizeUsd;
  for (let i = 0; i < 60; i++) {
    const mid = (a + b) / 2;
    if (net(mid) >= targetBps) b = mid; else a = mid;
  }
  return Number(((a + b) / 2).toFixed(2));
}

/**
 * Smallest size whose netBps reaches `targetBps`. Returns null when no rung
 * reaches the target, or 0 when even the smallest rung already clears it
 * (i.e. you are size-limited by impact, not by fixed costs).
 */
export function breakEvenUsd(rungs, targetBps = 0) {
  const sorted = [...rungs].filter((r) => Number.isFinite(r.netBps)).sort((a, b) => a.sizeUsd - b.sizeUsd);
  if (!sorted.length) return null;
  if (sorted[0].netBps >= targetBps) return 0;
  for (let i = 1; i < sorted.length; i++) {
    const lo = sorted[i - 1];
    const hi = sorted[i];
    if (lo.netBps < targetBps && hi.netBps >= targetBps) return solveCrossing(lo, hi, targetBps);
  }
  return null;
}

/**
 * Pick the size to trade.
 *
 *  - `floor-clearing`: the highest-profit rung that still clears the pair's
 *    floor. This is the answer the bot should use.
 *  - `below-floor`: nothing clears the floor, but some rung is still
 *    net-positive — tradeable only if you lower the floor.
 *  - `no-profitable-size`: every size loses money; `best` is the least-bad rung
 *    so the dashboard can say WHY (impact vs fixed cost).
 */
export function chooseSize(rungs, floorBps, minProfitUsd = 0) {
  const usable = rungs.filter((r) => Number.isFinite(r.netBps) && Number.isFinite(r.sizeUsd) && r.sizeUsd > 0);
  if (!usable.length) return { best: null, reason: 'no-data', breakEvenUsd: null, maxViableUsd: null };
  const absoluteFloor = Number.isFinite(Number(minProfitUsd)) ? Math.max(0, Number(minProfitUsd)) : 0;
  const requiredBps = (r) => Math.max(Number(floorBps) || 0, (absoluteFloor / r.sizeUsd) * 10_000);
  const clearing = usable.filter((r) => r.netBps >= requiredBps(r));
  const pickMax = (arr) => arr.reduce((a, b) => (b.profitUsd > a.profitUsd ? b : a));

  if (clearing.length) {
    const best = pickMax(clearing);
    return {
      best,
      reason: 'floor-clearing',
      breakEvenUsd: breakEvenUsd(usable, 0),
      maxViableUsd: Math.max(...clearing.map((r) => r.sizeUsd)),
    };
  }
  const positive = usable.filter((r) => r.netBps > 0);
  if (positive.length) {
    const best = pickMax(positive);
    return {
      best,
      reason: 'below-floor',
      breakEvenUsd: breakEvenUsd(usable, 0),
      maxViableUsd: null,
    };
  }
  // Nothing positive: report the least-bad rung and where break-even would be.
  const best = usable.reduce((a, b) => (b.netBps > a.netBps ? b : a));
  return {
    best,
    reason: 'no-profitable-size',
    breakEvenUsd: breakEvenUsd(usable, 0),
    maxViableUsd: null,
  };
}

/**
 * Walk a CEX order book for a notional and report the average fill vs the touch.
 *
 * `levels` is `[[price, qty], ...]` from a real depth snapshot; `side` is what
 * the bot does on that venue ('buy' walks asks, 'sell' walks bids). The gap
 * between the touch and the average fill IS this venue's impact at that size,
 * so growing the trade costs more bps instead of being assumed free.
 */
export function walkBook(levels, side, notionalUsd) {
  if (!levels?.length || !(notionalUsd > 0)) return null;
  let remaining = notionalUsd;
  let costUsd = 0;
  let qty = 0;
  for (const [px, qtyAtLevel] of levels) {
    if (!(px > 0) || !(qtyAtLevel > 0)) continue;
    const levelUsd = qtyAtLevel * px;
    const take = Math.min(remaining, levelUsd);
    qty += take / px;
    costUsd += take;
    remaining -= take;
    if (remaining <= 1e-9) break;
  }
  if (!(qty > 0)) return null;
  const topPx = levels[0]?.[0] ?? null;
  const avgPx = costUsd / qty;
  const impactBps = topPx > 0
    ? ((side === 'buy' ? avgPx - topPx : topPx - avgPx) / topPx) * 10_000
    : 0;
  return {
    avgPx,
    topPx,
    impactBps,
    filledUsd: costUsd,
    // True when the snapshot ran out before the notional was filled: the size
    // is beyond what this book can absorb in one shot.
    exhausted: remaining > 1e-9,
  };
}

/** Build the USD ladder a plan will walk (deduped, capped, wallet-bounded). */
export function buildLadder({ ladder, currentUsd, maxUsd, maxRungs = MAX_RUNGS } = {}) {
  const base = (ladder?.length ? ladder : DEFAULT_LADDER_USD)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > 0);
  const set = new Set(base);
  if (Number.isFinite(currentUsd) && currentUsd > 0) set.add(Number(currentUsd.toFixed(2)));
  let out = [...set].sort((a, b) => a - b);
  // A finite cap is a hard filter, INCLUDING a cap of 0 (no fundable size at
  // all). Only "no cap" (Infinity/undefined) skips the filter — treating 0 as
  // "uncapped" would suggest sizes the account cannot pay for.
  if (Number.isFinite(maxUsd)) out = out.filter((n) => n <= Math.max(0, maxUsd) + 1e-9);
  // Keep the smallest rungs (they find break-even) plus the largest (they find
  // the impact ceiling) when the cap forces a trim.
  if (out.length > maxRungs) {
    const head = out.slice(0, Math.ceil(maxRungs / 2));
    const tail = out.slice(-Math.floor(maxRungs / 2));
    out = [...new Set([...head, ...tail])].sort((a, b) => a - b);
  }
  return out;
}

/** USD size -> raw base units for a pair's input token. */
export function rawAmountForUsd(pair, sizeUsd, priceUsd) {
  const mint = MINTS[pair.base];
  if (!mint) return null;
  const px = pair.base === 'USDC' || pair.base === 'USDT' ? 1 : priceUsd;
  if (!(px > 0) || !(sizeUsd > 0)) return null;
  const human = sizeUsd / px;
  const raw = toRawAmount(mint, human);
  if (!raw || BigInt(raw) <= 0n) return null; // dust: below one raw unit
  return raw;
}

/**
 * Walks the ladder with REAL quotes and returns the plan.
 *
 * `scanner` is used only for the venue groups and the spread evaluation so the
 * planner prices exactly what the scan loop prices (same pinning, same buffer,
 * same thresholds). One rung = one `quotePairSpread` call = 2 quote requests.
 */
export class SizePlanner {
  constructor({ jupiter, config, scanner }) {
    this.jupiter = jupiter;
    this.config = config;
    this.scanner = scanner;
    this.busy = false;
  }

  /**
   * @param {object}  args
   * @param {object}  args.pair        pair record (needs .base/.quote/.id and pairSettings)
   * @param {string}  args.buyKey      venue group buying the base
   * @param {string}  args.sellKey     venue group selling it back
   * @param {number}  args.priceUsd    base token USD price
   * @param {number}  args.floorBps    pair floor (minProfitBps)
   * @param {number}  args.slippageBps tolerance for the quotes
   * @param {number}  args.bufferBps   execution buffer
   * @param {number}  args.solPriceUsd SOL price for the fixed-fee conversion
   * @param {number}  args.maxUsd      hard cap (wallet can fund + config cap)
   * @param {number[]} args.ladder     USD rungs to try
   */
  async plan({ pair, buyKey, sellKey, priceUsd, floorBps, minProfitUsd = 0, slippageBps = 50, bufferBps, solPriceUsd, maxUsd, ladder, quoteGross = null }) {
    const inputMint = MINTS[pair.base];
    const outputMint = MINTS[pair.quote];
    if (!inputMint || !outputMint) throw new Error(`Unknown mints for ${pair.id}`);
    const buyDexes = Scanner.VENUES[buyKey];
    const sellDexes = Scanner.VENUES[sellKey];
    // Venue groups only matter for the DEX round-trip walk; an injected
    // `quoteGross` (the DEX↔CEX leg) brings its own pricing.
    if (!quoteGross && (!buyDexes?.length || !sellDexes?.length)) {
      throw new Error(`Unknown venue combo ${buyKey}|${sellKey}`);
    }

    const fixedUsd = fixedCostUsd({
      estPriorityFeeLamports: this.config.estPriorityFeeLamports,
      solPriceUsd: solPriceUsd ?? 160,
      jitoTipLamports: this.config.jitoEnabled === false ? 0 : (this.config.jitoTipLamports ?? 0),
    });
    const buf = bufferBps ?? this.config.executionBufferBps ?? 8;
    const rungs = [];
    const tried = [];
    for (const sizeUsd of ladder) {
      // An injected `quoteGross(sizeUsd) -> grossBps|null` lets the same ladder
      // machinery price a DEX↔CEX leg (Jupiter quote + Binance book walk).
      if (quoteGross) {
        try {
          const g = await quoteGross(sizeUsd);
          if (g == null) { tried.push({ sizeUsd, skipped: 'no-route' }); continue; }
          // quoteGross returns a per-route spread object (legA/legB in/out amounts)
          // when it is the DEX spread path, or a bare grossBps number when it is the
          // CEX path. Normalise both to a number so rungEconomics sees bps.
          const grossBps = (typeof g === 'object' && g !== null && Number.isFinite(g.grossBps))
            ? g.grossBps
            : (typeof g === 'object' && g !== null
                ? Number(((BigInt(g.legB?.outAmount ?? 0n) - BigInt(g.legA?.inAmount ?? 0n)) * 10_000n) / (BigInt(g.legA?.inAmount ?? 1n)))
                : Number(g));
          rungs.push(rungEconomics({ sizeUsd, grossBps, bufferBps: buf, fixedUsd }));
        } catch (err) {
          tried.push({ sizeUsd, skipped: String(err.message || err).slice(0, 120) });
        }
        continue;
      }
      const rawAmount = rawAmountForUsd(pair, sizeUsd, priceUsd);
      if (!rawAmount) { tried.push({ sizeUsd, skipped: 'dust' }); continue; }
      // Price the ladder's own direction: spend the QUOTE asset on the buy
      // venue, sell the tokens it bought on the sell venue. Same size, same
      // venues the scan ranked.
      const quoteHuman = pair.quote === 'SOL' ? sizeUsd / (solPriceUsd ?? 160) : sizeUsd;
      const rawQuote = toRawAmount(outputMint, quoteHuman);
      try {
        const spread = await this.scanner.quoteVenues(pair, buyKey, sellKey, {
          rawQuoteAmount: rawQuote, slippageBps,
        });
        if (!spread) { tried.push({ sizeUsd, skipped: 'no-route' }); continue; }
        // Measure the round trip's own gross edge at THIS size (impact included).
        const inRaw = BigInt(spread.legA.inAmount);
        const backRaw = BigInt(spread.legB.outAmount);
        const grossBps = inRaw > 0n ? Number(((backRaw - inRaw) * 10_000n) / inRaw) : 0;
        const rung = rungEconomics({ sizeUsd, grossBps, bufferBps: buf, fixedUsd });
        // Preserve the exact size-specific quote evidence. The paper worker
        // must consume these legs, not infer a fill from the planner's summary.
        rung.legA = spread.legA;
        rung.legB = spread.legB;
        rung.buyPools = spread.buyPools ?? [];
        rung.sellPools = spread.sellPools ?? [];
        rungs.push(rung);
      } catch (err) {
        tried.push({ sizeUsd, skipped: String(err.message || err).slice(0, 120) });
      }
    }

    const { best, reason, breakEvenUsd: be, maxViableUsd } = chooseSize(rungs, floorBps, minProfitUsd);
    const smallest = rungs.length ? rungs.reduce((a, b) => (b.sizeUsd < a.sizeUsd ? b : a)) : null;
    const largest = rungs.length ? rungs.reduce((a, b) => (b.sizeUsd > a.sizeUsd ? b : a)) : null;
    // Gross drift from the smallest to the largest rung. Negative means the
    // spread SHRANK as size grew (impact won); positive means the bigger size
    // got a better price (the DEX and CEX sides can disagree). Reported with
    // its sign instead of being called "drag" unconditionally.
    const grossDriftBps = (smallest && largest && largest !== smallest)
      ? largest.grossBps - smallest.grossBps
      : 0;

    return {
      pair: pair.id,
      venues: { buy: buyKey, sell: sellKey },
      at: new Date().toISOString(),
      floorBps,
      minProfitUsd: Number.isFinite(Number(minProfitUsd)) ? Math.max(0, Number(minProfitUsd)) : 0,
      bufferBps: buf,
      fixedCostUsd: fixedUsd,
      priceUsd: priceUsd ?? null,
      rungs: rungs.map((r) => ({
        sizeUsd: r.sizeUsd, grossBps: r.grossBps, costBps: r.costBps,
        priorityBps: r.priorityBps, netBps: r.netBps, profitUsd: r.profitUsd,
        // Raw two-leg amounts and pool evidence are intentionally retained for
        // independent paper evaluation and audit at each tested notional.
        legA: r.legA ?? null,
        legB: r.legB ?? null,
        buyPools: r.buyPools ?? [],
        sellPools: r.sellPools ?? [],
      })),
      skipped: tried,
      suggested: best ? {
        sizeUsd: best.sizeUsd, netBps: best.netBps, profitUsd: best.profitUsd,
        grossBps: best.grossBps, costBps: best.costBps,
      } : null,
      reason,
      breakEvenUsd: be,
      maxViableUsd,
      grossDriftBps: Number(grossDriftBps.toFixed(2)),
    };
  }
}
