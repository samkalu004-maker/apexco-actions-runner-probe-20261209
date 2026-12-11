import { toRawAmount } from './utils.js';
import { MINTS, DECIMALS, pairSettings } from './config.js';
import { edgeInQuote, fmtQuote, quoteAsset } from './units.js';

// --- Alert Cache: prevents spamming the same unmapped venue per scan cycle ---
const alertCache = new Set();

/** Log (and optionally notify) that a venue label did not route.
 *
 * This used to call `require('./config.js')` and an unimported `axios` from
 * inside an ES module. `require` is not defined here, so the very first time a
 * Jupiter quote threw (5xx, or a 429 that exhausted its retries) this function
 * raised a ReferenceError — and because it is awaited inside the quote's catch
 * block, that error escaped `scanLadder()` and aborted the entire pair. A
 * logging helper must never be able to kill a scan, so it is now pure JS and
 * cannot throw.
 */
function poolEvidenceForQuote(quote, { inputMint, outputMint, allowedDexes } = {}) {
  const steps = Array.isArray(quote?.routePlan) ? quote.routePlan : [];
  if (!steps.length) return null;
  const pools = [];
  let percentTotal = 0;
  let hasPercent = false;
  for (const step of steps) {
    const info = step?.swapInfo;
    const key = String(info?.ammKey || '');
    const label = String(info?.label || '');
    // Require a concrete Solana pool address, the requested DEX label, and a
    // single-hop mint pair. An unrestricted or relabelled route is not evidence.
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key)
      || !allowedDexes?.includes(label)
      || info?.inputMint !== inputMint
      || info?.outputMint !== outputMint) return null;
    if (step.percent != null) {
      const pct = Number(step.percent);
      if (!Number.isFinite(pct) || pct <= 0) return null;
      percentTotal += pct;
      hasPercent = true;
    }
    pools.push({ ammKey: key, label, inAmount: String(info.inAmount || ''), outAmount: String(info.outAmount || '') });
  }
  if (hasPercent && Math.abs(percentTotal - 100) > 0.01) return null;
  return pools;
}

async function triggerUnknownVenueAlert(rawLabel, pairString, error = null) {
  try {
    const cacheKey = rawLabel + '_' + pairString;
    if (alertCache.has(cacheKey)) return; // Already flagged this cycle
    alertCache.add(cacheKey);
    const raw = error ? String(error.message || error) : 'no route returned';
    const safe = raw.replace(/([?&](?:api[-_]?key|key|token|secret)=)[^&#\\s]+/gi, '$1[redacted]').slice(0, 180);
    console.error(`[scanner] venue "${rawLabel}" unavailable for ${pairString}: ${safe}`);
  } catch { /* a diagnostic must never break a scan */ }
}

/** Cross-DEX scanner.
 * THE TRADE IT LOOKS FOR (2026-10 redesign): one TOKEN, priced on every Solana
 * DEX stack at once, bought on the venue quoting it CHEAPEST and sold on the
 * venue quoting it RICHEST. Both legs are on-chain DEX swaps in the same token:
 * legA = quote -> token   on `buyVenue`   (the wallet spends SOL)
 * legB = token -> quote   on `sellVenue`  (the wallet gets SOL back)
 * grossBps is measured on the QUOTE side (quote in -> quote out), so a
 * positive number means the loop returned more SOL than it spent. Nothing here
 * trades a token against a stable, and no leg leaves Solana's DEXes.
 * Every scan of a pair walks the whole venue ladder (see `scanLadder`), not a
 * pre-baked combo list: the buy venue and the sell venue are decided from the
 * measured prices of THAT cycle, so whichever DEX is out of line is the one the
 * bot snipes.
*/
export class Scanner {
  /** Venue groups used to pin routes via Jupiter's `dexes` parameter.
   * Trimmed to the pools that can actually FILL a small trade (vetted when the
   * size was 0.1-0.2 SOL; the band is now $20-$100 per trade, see config.DEXES).
   * The removed groups (phoenix, manifest, bisonfi, zerofi, onedex, solfi2,
   * invariant, aldrin — see config.DEXES) were order books and new venues with
   * almost no depth: a $20 order cannot take the "spread" they quote, and those
   * rows were exactly what the plausibility guard kept labelling artifacts.
   * Spending quote budget there also starved the venues that really trade.
   * Stacks are still split (AMM vs CLMM vs DLMM) so the matrix can price the
   * same protocol's pool types against each other — that intra-stack spread is
   * where a stale pool shows up first. `pump` is the meme pool: the venue a
   * memecoin is deepest on, so the meme pairs are never locked out of a route.
   */
  static VENUES = {
    // `*_any` groups span a whole protocol stack so a single missing pool can't
    // make the combo unroutable (a single-venue group returns NO_ROUTES_FOUND
    // whenever that venue has no DIRECT pool for the pair). The split groups
    // exist so the same protocol's pool types can be priced against each other.
    // LABELS ARE JUPITER'S, NOT OURS. The previous values (`Raydium_AMM_v4`,
    // `Orca_Whirlpool`, `Pump.fun Amm`) were invented and answered
    // HTTP 400 NO_ROUTES_FOUND — verified live per label. Because every stack's
    // family quote therefore failed, each one fell through to the unrestricted
    // ALL_DEXES route, so all four "venues" returned the IDENTICAL price
    // (measured: raydium = orca = meteora = pump = 0.014855) and a cross-DEX
    // spread could never be non-zero. It also doubled the request count per
    // ladder, which is what kept exhausting the rate limit.
    // Family groups deliberately span a whole protocol stack, so one pool type
    // having no direct route cannot make the stack unroutable.
    raydium: ['Raydium', 'Raydium CLMM', 'Raydium CP', 'Raydium Launchlab'],
    raydium_cpmm: ['Raydium CP'],
    raydium_launchlab: ['Raydium Launchlab'],
    raydium_amm: ['Raydium'],
    raydium_clmm: ['Raydium CLMM'],
    orca: ['Whirlpool', 'Orca V2'],
    orca_v2: ['Orca V2'],
    whirlpool: ['Whirlpool'],
    meteora: ['Meteora', 'Meteora DLMM', 'Meteora DAMM v2'],
    meteora_damm_v2: ['Meteora DAMM v2'],
    meteora_amm: ['Meteora'],
    meteora_dlmm: ['Meteora DLMM'],
    pump: ['Pump.fun', 'Pump.fun Amm'],
  };

  /** Legacy (buy venue, sell venue) pairs, ordered by how often they are worth
   * pricing.
   *
   * The scan no longer walks a pre-baked matrix: `scanLadder` prices every venue
   * and derives the pair from LIVE prices. This list survives as the executor's
   * fallback shortlist ("if the scanned route fails, which two venues do we try
   * next?") and for `scanPair`, so it stays ordered the same way it always was:
   * the cross-stack Raydium/Orca/Meteora pairs first, then the intra-stack
   * AMM-vs-CLMM/DLMM pairs, then the Pump.fun meme pairs.
   */
  static DEFAULT_MATRIX = (() => {
    const matrix = [
      // Classic cross-venue stacks
      ['raydium', 'orca'],          // 0
      ['raydium', 'meteora'],       // 1
      ['orca', 'raydium'],          // 2
      ['orca', 'meteora'],          // 3
      ['meteora', 'raydium'],       // 4
      ['meteora', 'orca'],          // 5
      // Intra-stack: same protocol, different pool type (AMM vs CLMM/DLMM)
      ['raydium_clmm', 'raydium_amm'],  // 6
      ['meteora_dlmm', 'meteora_amm'],  // 7
      ['orca_v2', 'whirlpool'],         // 8
      // Meme pool against the liquidity pools: where a fresh Pump.fun pool
      // disagrees with the established AMMs.
      ['pump', 'raydium'],          // 9
      ['pump', 'orca'],             // 10
      ['pump', 'meteora'],          // 11
      ['raydium', 'pump'],          // 12
      ['orca', 'pump'],             // 13
    ];
    return matrix;
  })();

  /** Deep slices alternate between these matrix index sets (must cover all). */
  static DEEP_SLICES = [
    [0, 1, 2, 3, 4],
    [5, 6, 7, 8, 9],
    [10, 11, 12, 13],
  ];

  constructor({ jupiter, config }) {
    this.jupiter = jupiter;
    this.config = config;
    this.lastError = null;
    this.lastScan = null;

    // Pair health manager integration. Duck-typed on purpose: this module is an
    // ES module, so the old `require('./pair_manager')` would have thrown a
    // ReferenceError the moment a pairManager was configured.
    const pm = config.pairManager || null;
    this.pairManager = pm && typeof pm.isPairHealthy === 'function' ? pm : null;
  }

  resolveMints(pair) {
    const inputMint = MINTS[pair.base];
    const outputMint = MINTS[pair.quote];
    return { inputMint, outputMint };
  }

  /** Raw input amount for a pair: pair-specific override or adaptive floor based on pool depth tier.
   * Tiers: small=10 units, medium=5 units (default), large=1 unit.
   * Override takes precedence if configured per-pair in config.pairDepths.
   */
  rawAmountFor(pair) {
    const { inputMint } = this.resolveMints(pair);
    const override = this.config.pairRawAmounts?.[pair.id];
    if (override) return toRawAmount(inputMint, override);

    // Adaptive floor based on pair depth tier from config.pairDepths
    const depthTier = this.config.pairDepths?.[pair.id] || 'medium';
    const depthTiers = {
      small:  toRawAmount(inputMint, 10.0),   // minimum for thin pools
      medium: toRawAmount(inputMint, 5.0),    // default (was hardcoded 5.0)
      large:  toRawAmount(inputMint, 1.0),    // aggressive for deep pools
    };
    return (depthTiers[depthTier] || depthTiers.medium);
  }

  /** Venue stacks the cross-DEX ladder prices, in preference order.
   *
   * These are the four stacks that hold essentially all Solana liquidity. The
   * ladder re-derives the buy/sell pair from live prices every scan, so it does
   * not need the 14-entry buy×sell matrix: every stack is priced against every
   * other by construction (cheapest ask vs richest bid).
   */
  static LADDER_STACKS = ['raydium', 'orca', 'meteora', 'pump'];

  /** Raw amount of the QUOTE asset this pair trades at — what the wallet spends.
   *
   * The bot keeps every size in USD and restates it in the pair's quote asset
   * each cycle (`config.pairQuoteRawAmounts`); falling back to the configured
   * USD size at the last SOL price keeps the ladder usable before the first
   * price sync.
   */
  rawQuoteAmountFor(pair) {
    const quoteMint = MINTS[pair.quote];
    if (!quoteMint) return null;
    const stored = Number(this.config.pairQuoteRawAmounts?.[pair.id]);
    if (Number.isFinite(stored) && stored > 0) return toRawAmount(quoteMint, stored);
    const usd = Number(this.config.tradeAmountUsd) || 0;
    const px = Number(this.config.solPriceUsd) || 160;
    // Fundable size: the operator's chosen notional, quoted in the pair's quote asset.
    if (usd > 0) {
      const human = pair.quote === 'SOL' ? usd / px : usd;
      return toRawAmount(quoteMint, human);
    }
    // Unfunded / zero-size: quote at the smallest amount that still yields a route,
    // so the arbitrage scanner keeps discovering ladders instead of stalling every pair.
    // Stable-quoted pairs: 1 unit of the stable is enough to route on deep pools.
    if (pair.quote !== 'SOL') return toRawAmount(quoteMint, 1);
    // SOL-quoted pairs: ~0.0005 SOL is the smallest routable SOL amount on deep pools.
    return toRawAmount(quoteMint, 0.0005);
  }

  /** Quote one (buy venue, sell venue) pair FRESH, in the ladder's direction:
   * spend the quote asset on `buyKey`, then sell the tokens received on
   * `sellKey`. Returns `{ buyVenue, sellVenue, legA, legB }` or null when either
   * leg has no route on its pinned venue.
   */
  /** Quote a (buy venue, sell venue) pair FRESH, in the ladder's direction:
   * spend the quote asset on `buyKey`, then sell the tokens received on
   * `sellKey`. Returns `{ buyVenue, sellVenue, legA, legB }` or null when either
   * leg has no route on its pinned venue.
   *
   * Each leg is constrained to its requested venue stack. Missing routes are
   * skipped rather than replaced with an unrestricted route from another DEX.
   */
  async quoteVenues(pair, buyKey, sellKey, { rawQuoteAmount = null, slippageBps = null } = {}) {
    const { inputMint: baseMint, outputMint: quoteMint } = this.resolveMints(pair);
    if (!baseMint || !quoteMint) return null;
    if (baseMint === quoteMint) {
      this.lastError = `pair ${pair.id} uses the same asset on both sides`;
      return null;
    }
    const rawAmount = rawQuoteAmount ?? this.rawQuoteAmountFor(pair);
    if (!rawAmount) return null;
    const s = pairSettings(this.config, pair);
    const slip = slippageBps ?? s.slippageBps;
    // Never fall back to an unrestricted quote: it may use a different DEX
    // while this result is still labelled as buyKey/sellKey, fabricating spreads.
    // legA: quote -> base on the buy stack (spend the quote asset, buy the token).
    let legA = null;
    const buyDexes = Scanner.VENUES[buyKey];
    // Alert if this venue label is not one we've mapped to Jupiter format.
    if (buyDexes && !buyDexes.length) {
      await triggerUnknownVenueAlert(String(buyKey), pair.id);
    }
    if (buyDexes?.length) {
      try {
        legA = await this.jupiter.quote({ inputMint: quoteMint, outputMint: baseMint, amount: rawAmount, slippageBps: slip, dexes: buyDexes });
      } catch (err) {
        // Preserve the actual Jupiter failure; it may be a 429/5xx, not a bad DEX label.
        await triggerUnknownVenueAlert(String(buyKey), pair.id, err);
        /* no unrestricted fallback: this venue leg is unavailable */
      }
      if (!legA || !legA.outAmount || BigInt(legA.outAmount) <= 0n
        || !poolEvidenceForQuote(legA, { inputMint: quoteMint, outputMint: baseMint, allowedDexes: buyDexes })) {
        legA = null;
        await triggerUnknownVenueAlert(String(buyKey), pair.id, new Error('missing or mismatched direct-pool evidence'));
      }
    }
    if (!legA?.outAmount) return null;
    const buyPools = poolEvidenceForQuote(legA, { inputMint: quoteMint, outputMint: baseMint, allowedDexes: buyDexes });
    // legB: base -> quote on the sell stack (sell the token back to the quote asset).
    let legB = null;
    const sellDexes = Scanner.VENUES[sellKey];
    if (sellDexes?.length) {
      try {
        legB = await this.jupiter.quote({ inputMint: baseMint, outputMint: quoteMint, amount: legA.outAmount, slippageBps: slip, dexes: sellDexes });
      } catch (err) {
        // If Jupiter rejects the venue format, alert once per cycle.
        await triggerUnknownVenueAlert(String(sellKey), pair.id, err);
        /* no unrestricted fallback: this venue leg is unavailable */
      }
      if (!legB || !legB.outAmount || BigInt(legB.outAmount) <= 0n
        || !poolEvidenceForQuote(legB, { inputMint: baseMint, outputMint: quoteMint, allowedDexes: sellDexes })) {
        legB = null;
        await triggerUnknownVenueAlert(String(sellKey), pair.id, new Error('missing or mismatched direct-pool evidence'));
      }
    }
    if (!legB?.outAmount) return null;
    const sellPools = poolEvidenceForQuote(legB, { inputMint: baseMint, outputMint: quoteMint, allowedDexes: sellDexes });
    return { buyVenue: buyKey, sellVenue: sellKey, legA, legB, buyPools, sellPools };
  }

  /** THE CROSS-DEX SNIPE: price the token on every venue stack of one cycle,
   * then buy on the cheapest and sell on the richest.
   *
   * 1. Ask every reachable stack for its BID at the trade size (token -> quote).
   *    That is one comparable price per venue, impact included, so the stacks are
   *    ranked on what they would actually pay — not on a mid price.
   * 2. The richest bid is where the token is SOLD; the poorest is where it is
   *    BOUGHT (the same size buys more tokens there).
   * 3. Quote the real round trip (quote -> token on the buy stack, token -> quote
   *    on the sell stack) and evaluate it. With spare quote budget the next-richest
   *    sell stacks are tested too, so a venue that quotes well but cannot fill
   *    does not hide the one that can.
   *
   * Cost: `venues + 2` quotes (2 + N with N sell tests), against 2 per combo for
   * the old matrix — so every scan can cover the WHOLE DEX set for a pair instead
   * of rotating through a pre-baked subset.
   */
  async scanLadder(pair, { maxQuotes = 6 } = {}) {
    // Clear alert cache at start of each scan cycle so per-cycle dedup
    // does not persist alerts across minutes/hours.
    alertCache.clear();

    // Pair health check: filter out pairs with insufficient on-chain liquidity
    if (this.pairManager) {
      const isHealthy = this.pairManager.isPairHealthy(pair.id);
      if (!isHealthy) {
        console.log(`⚠️ Pair ${pair.id} removed from ladder - insufficient on-chain liquidity (below $5000 threshold)`);
        this.lastError = `pair ${pair.id} unhealthy - insufficient liquidity`;
        return null;
      }
      // Optionally log unhealthy pair details
      if (this.pairManager.isPairUnhealthy(pair.id)) {
        const unhealthyInfo = this.pairManager.getUnhealthyPairs().has(pair.id);
        if (unhealthyInfo) {
          console.log(`   (pair ${pair.id} below $5k min liquidity threshold)`);
        }
      }
    }

    const { inputMint: baseMint, outputMint: quoteMint } = this.resolveMints(pair);
    if (!baseMint || !quoteMint) return null;
    if (baseMint === quoteMint) {
      this.lastError = `pair ${pair.id} uses the same asset on both sides`;
      return null;
    }
    const rawBase = this.rawAmountFor(pair);
    const rawQuote = this.rawQuoteAmountFor(pair);
    if (!rawBase || !rawQuote) return null;
    const s = pairSettings(this.config, pair);
    // Meme pairs live on Pump.fun; putting it first means a tight quote budget
    // never locks the deepest meme venue out of the ladder.
    const order = pair.pool === 'meme'
      ? ['pump', ...Scanner.LADDER_STACKS.filter((k) => k !== 'pump')]
      : [...Scanner.LADDER_STACKS];
    // Two quotes are always reserved for the round trip, so the bid sweep may
    // use `maxQuotes - 2`. It also keeps going past that mark while fewer than
    // two venues have answered: one venue with no direct pool (Pump.fun on an
    // established token, say) must not leave the ladder with nothing to compare.
    const bidCap = Math.max(2, maxQuotes - 2);
    const bids = [];
    const skipped = [];
    const quoteDecimals = 10 ** (DECIMALS[pair.quote] ?? 9);
    // `spent` counts EVERY request, including the venues that answered "no
    // route" — those still cost a quote, so the sell tests must be sized from
    // what is actually left, not from how many bids happened to succeed.
    // A missing family route is not a bid for that venue. An unrestricted
    // quote can use another DEX and would make venue attribution false.
    let spent = 0;
    for (const key of order) {
      if (bids.length >= bidCap) break;
      // Keep two quotes for the round trip once there is something to compare;
      // before that, keep searching for a second venue.
      if (spent >= maxQuotes - 2 && bids.length >= 2) break;
      if (spent >= maxQuotes - 1) break;
      spent += 1;
      let q = null;
      const familyDexes = Scanner.VENUES[key];
      // Tier 1: the stack's own multi-dex family (e.g. Raydium + Raydium CLMM).
      try {
        q = await this.jupiter.quote({
          inputMint: baseMint, outputMint: quoteMint, amount: rawBase, slippageBps: s.slippageBps, dexes: familyDexes,
        });
      } catch (err) {
        // If Jupiter rejects the venue format, alert once per cycle.
        await triggerUnknownVenueAlert(String(key), pair.id, err);
        skipped.push({ venue: key, reason: `family-route-error: ${String(err.message || err).slice(0, 100)}` });
      }
      // Do not substitute a full-universe quote for a venue-specific bid.
      if (!q || !q.outAmount || BigInt(q.outAmount) <= 0n) q = null;
      if (!q || !q.outAmount || BigInt(q.outAmount) <= 0n) {
        skipped.push({ venue: key, reason: 'no route on this venue stack' });
        continue;
      }
      bids.push({ venue: key, outAmount: BigInt(q.outAmount), priceQuote: Number(q.outAmount) / quoteDecimals });
    }
    if (bids.length < 2) {
      this.lastError = bids.length ? `only ${bids[0].venue} quotes ${pair.id}` : `no venue quotes ${pair.id}`;
      return null;
    }
    // Rich first: [0] pays the most quote for the same tokens.
    bids.sort((a, b) => (b.outAmount > a.outAmount ? 1 : b.outAmount < a.outAmount ? -1 : 0));
    // A round trip is two quotes: only as many sell venues as the leftover
    // budget can actually price.
    const remaining = Math.max(2, maxQuotes - spent);
    const sellTests = Math.max(1, Math.min(bids.length - 1, Math.floor(remaining / 2)));
    const sellVenues = bids.slice(0, sellTests);
    const buyVenue = bids[bids.length - 1].venue;   // poorest bid = cheapest ask
    const richest = bids[0].priceQuote;
    const prices = bids.map((b) => ({
      venue: b.venue,
      priceQuote: b.priceQuote,
      bpsVsBest: richest > 0 ? Number((((b.priceQuote - richest) / richest) * 10_000).toFixed(1)) : null,
    }));
    const results = [];
    const prev = this._currentPair;
    this._currentPair = pair;
    try {
      for (const sell of sellVenues) {
        if (sell.venue === buyVenue) continue;
        try {
          const spread = await this.quoteVenues(pair, buyVenue, sell.venue, {
            rawQuoteAmount: rawQuote, slippageBps: s.slippageBps,
          });
          if (!spread) { skipped.push({ venue: `${buyVenue}->${sell.venue}`, reason: 'no round-trip route' }); continue; }
          results.push({ ...spread, ...this.evaluateSpread(spread) });
        } catch (err) {
          skipped.push({ venue: `${buyVenue}->${sell.venue}`, reason: String(err.message || err).slice(0, 120) });
        }
      }
    } finally {
      this._currentPair = prev;
    }
    this.lastScan = { pair: pair.id, prices, at: Date.now() };
    return {
      pair,
      // Cheapest DEX to buy on, richest to sell on — the ladder's own answer,
      // shown even when the spread is negative (that IS the reading).
      buyVenue,
      sellVenue: sellVenues[0]?.venue ?? null,
      prices,
      best: results.sort((a, b) => b.netBps - a.netBps)[0] ?? null,
      all: results,
      skipped,
      notionalUsd: this.config.tradeAmountUsd,
    };
  }

  /** Scan one pair across the venue matrix; returns { pair, best, all } or null.
   * `deep` scans the (possibly sliced) full matrix; shallow scans only the
   * pair's cheap subset to conserve the per-minute rate-limit budget.
   */
  async scanPair(pair, { deep = false, deepSlice = null } = {}) {
    const { inputMint, outputMint } = this.resolveMints(pair);
    if (!inputMint || !outputMint) return null;
    const matrix = deep
      ? (deepSlice
        ? Scanner.DEFAULT_MATRIX.filter((_, i) => Scanner.DEEP_SLICES[deepSlice].includes(i))
        : Scanner.DEFAULT_MATRIX)
      : Scanner.DEFAULT_MATRIX.filter((_, i) => (pair.combos ?? [0, 1]).includes(i));
    const results = [];
    this._currentPair = pair; // evaluateSpread reads per-pair thresholds
    try {
      for (const [buyKey, sellKey] of matrix) {
        try {
          // Same direction as the ladder: spend the quote asset on the buy
          // venue, sell the tokens on the sell venue.
          const spread = await this.quoteVenues(pair, buyKey, sellKey);
          if (!spread) continue;
          results.push({ ...spread, ...this.evaluateSpread(spread) });
        } catch (err) {
          this.lastError = String(err.message || err).slice(0, 160);
        }
      }
    } finally {
      this._currentPair = null;
    }
    if (!results.length) return null;
    results.sort((a, b) => b.netBps - a.netBps);
    return { pair, best: results[0], all: results };
  }

  /** Quote + evaluate ONE (buy venue, sell venue) combo for a pair.
   *
   * The budget-rotated scan loop (bot.scanOnce) prices a few combos per cycle
   * instead of sweeping every pair × venue each tick, so it needs a single-
   * combo entry point. Per-pair thresholds still come from `_currentPair`,
   * exactly as in `scanPair`. Returns the evaluated combo, or null when the
   * route is unroutable / the quote call failed (one bad combo is not a
   * failed scan).
   */
  async scanCombo(pair, buyKey, sellKey) {
    const prev = this._currentPair;
    this._currentPair = pair;
    try {
      const spread = await this.quoteVenues(pair, buyKey, sellKey);
      if (!spread) return null;
      return { ...spread, ...this.evaluateSpread(spread) };
    } catch (err) {
      this.lastError = String(err.message || err).slice(0, 160);
      return null;
    } finally {
      this._currentPair = prev;
    }
  }

  /** Round-trip economics for one (buy venue, sell venue) combination.
   *
   * IMPORTANT: Jupiter quote outAmounts are NET of pool fees and the quoted
   * price impact already — grossBps below is therefore the true tradable
   * edge between the two venue stacks. We only subtract (a) a small buffer
   * for the price moving between leg 1 landing and leg 2 executing and
   * (b) the expected priority fee, as bps of notional.
   */
  evaluateSpread({ legA, legB }, { needsAta = null } = {}) {
    // legA is the leg that SPENDS the quote asset (quote -> token, on the buy
    // venue) and legB returns it (token -> quote, on the sell venue), so the
    // round trip is measured in the asset the wallet actually holds.
    const inRaw = BigInt(legA.inAmount);
    const midRaw = BigInt(legA.outAmount);
    const backRaw = BigInt(legB.outAmount);
    const grossBps = Number(((backRaw - inRaw) * 10_000n) / inRaw);
    const bufferBps = this.config.executionBufferBps ?? 8;
    const notionalUsd = Number(this.config.tradeAmountUsd) || 0;
    // FIXED COSTS, in the unit that actually gets paid.
    //
    //  - Priority fee: per leg, at the LIVE SOL price. The old model converted
    //    at a hardcoded $160, so at SOL $105 it overstated its own accuracy by
    //    ~50% — and every "costBps" the board showed was off by the same amount.
    //  - Jito tip: the atomic path embeds a tip in EACH leg's transaction, so it
    //    is a per-leg cost too (0 when bundles are disabled).
    //  - ATA rent: the first trade in a token pays ~0.00204 SOL to create its
    //    token account. At $5 that alone is ~430 bps, which is why a $5 trade in
    //    a NEW token can never be profitable and the snipe gate must know it.
    //    `needsAta` is authoritative at execution time; at scan time it is
    //    unknown (null) and the rent is NOT assumed, so the scan stays an upper
    //    bound and the gate does the strict accounting.
    const solPx = Number(this.config.solPriceUsd) > 0 ? Number(this.config.solPriceUsd) : 160;
    const LEGS = 2;
    const prioLamports = Math.max(0, Number(this.config.estPriorityFeeLamports ?? 30_000));
    const tipLamports = this.config.jitoEnabled === false ? 0 : Math.max(0, Number(this.config.jitoTipLamports ?? 1_000));
    const feeUsd = ((prioLamports + tipLamports) * LEGS / 1e9) * solPx;
    const pairNeedsAta = needsAta ?? Boolean(this._currentPair?.needsAta);
    const rentUsd = pairNeedsAta ? Math.max(0, Number(this.config.ataRentSol ?? 0.00203928)) * solPx : 0;
    const fixedUsd = feeUsd + rentUsd;
    const haveNotional = notionalUsd > 0;
    // A $0 notional used to make `fixedBps` Infinity, so `netBps` was
    // -Infinity on EVERY row and serialised to null in the API. There is no
    // bps cost at zero size, so report the fixed part as null and refuse the
    // row outright rather than printing a number nobody can act on.
    const fixedBps = haveNotional ? (fixedUsd / notionalUsd) * 10_000 : null;
    // `costBps` is what this size pays no matter which venues are used: the
    // cross-leg buffer plus the fixed fees, in bps of notional. Reporting it
    // separately is what makes a red row explainable: the pair must quote this
    // much gross BEFORE its own floor even starts to matter (at $5 the fixed
    // part alone is ~20 bps, at $50 it is ~2 bps).
    const costBps = fixedBps == null ? bufferBps : bufferBps + fixedBps;
    const netBps = grossBps - costBps;
    const profitUsd = haveNotional ? (netBps / 10_000) * notionalUsd : 0;
    const s = pairSettings(this.config, this._currentPair ?? {});
    return {
      inRaw: inRaw.toString(),
      midRaw: midRaw.toString(),
      backRaw: backRaw.toString(),
      grossBps,
      costBps,
      netBps,
      profitUsd,
      notionalUsd,
      // Cost breakdown, in the units the operator can check against the chain:
      // what the two legs pay in fees, and the one-off rent this trade would
      // create (0 when the token account already exists).
      feeUsd,
      rentUsd,
      fixedCostUsd: fixedUsd,
      needsAta: pairNeedsAta,
      solPriceUsd: solPx,
      floorBps: s.minProfitBps,
      minProfitUsd: s.minProfitUsd,
      // Gross a route must quote before it can clear `floorBps` at this size.
      minViableGrossBps: s.minProfitBps + costBps,
      meetsThreshold: haveNotional && netBps >= s.minProfitBps && profitUsd >= s.minProfitUsd,
    };
  }

  /** DEX↔CEX spread economics for one pair.
   *
   * `dexQuote` is legA of the round-trip = a Jupiter quote SELLING the base
   * FOR the quote asset (base -> quote). Its INPUT is the base token and its
   * OUTPUT is the quote asset, so the DEX-implied base price is:
   *   dexPx = (USD value of quote received) / (base tokens sold)
   * compared against the CEX best bid/ask, both directions:
   *  A) buy on DEX, sell on CEX — edge = (cexBid − dexPx) / dexPx
   *  B) buy on CEX, sell on DEX — edge = (dexPx − cexAsk) / cexAsk
   *
   * Costs (bps of notional): DEX leg = execution buffer + expected priority
   * fee; CEX leg = taker fee. `slippageBps` is tolerance, not cost.
   */
  evaluateCexSpread({ pair, dexQuote, cex, quoteUsd, dexQuoteAgeSec = 0, notionalUsd: requestedNotionalUsd = null }) {
    const cfgCex = this.config.binance ?? {};
    // Staleness guard: a DEX quote compared against a LIVE book is only
    // meaningful while it is fresh. An old quote produces a fake spread (a
    // 4-minute-old price vs today's bid is not an arbitrage), so the pair is
    // skipped and reported instead of being shown as an opportunity.
    if (dexQuoteAgeSec > (cfgCex.maxQuoteAgeSec ?? 120)) return null;
    const inRaw = BigInt(dexQuote.inAmount);   // base units (legA input)
    const outRaw = BigInt(dexQuote.outAmount); // quote units (legA output)
    const requestedSize = Number(requestedNotionalUsd);
    const notionalUsd = Number.isFinite(requestedSize) && requestedSize > 0
      ? requestedSize : Number(this.config.tradeAmountUsd);
    if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) return null;
    const baseHuman = Number(inRaw) / 10 ** this._decimals(pair.base);
    const quoteHuman = Number(outRaw) / 10 ** this._decimals(pair.quote);
    if (!(baseHuman > 0) || !(quoteHuman > 0)) return null;

    const quoteIsStable = pair.quote === 'USDT' || pair.quote === 'USDC';
    const quoteUsdValue = quoteHuman * (quoteIsStable ? 1 : quoteUsd);
    const dexPx = quoteUsdValue / baseHuman; // USD per base token via the DEX leg
    if (!(dexPx > 0)) return null;

    const dexExecBps = (this.config.executionBufferBps ?? 8)
      + (notionalUsd > 0 ? (((this.config.estPriorityFeeLamports ?? 30_000) / 1e9) * (quoteUsd ?? 160)) / notionalUsd * 10_000 : 0);
    const totalCostBps = dexExecBps + (this.config.binance?.feeBps ?? 10);

    const buyDexSellCex = cex.bid > 0 ? ((cex.bid - dexPx) / dexPx) * 10_000 - totalCostBps : -Infinity;
    const buyCexSellDex = cex.ask > 0 ? ((dexPx - cex.ask) / cex.ask) * 10_000 - totalCostBps : -Infinity;

    const best = buyDexSellCex >= buyCexSellDex
      ? { direction: 'buy-dex-sell-cex', netBps: buyDexSellCex, cexSide: 'SELL' }
      : { direction: 'buy-cex-sell-dex', netBps: buyCexSellDex, cexSide: 'BUY' };
    const s = pairSettings(this.config, pair);
    const profitUsd = best.netBps === -Infinity ? -Infinity : (best.netBps / 10_000) * notionalUsd;
    // Plausibility guard: real DEX↔CEX dislocations are single/double-digit bps.
    // Anything past maxEdgeBps is a data artifact — the usual causes are a
    // direct-only route through a near-empty pool, a mismatched mint/decimals
    // pair, or a price from a different market regime. Such a row must never be
    // presented as "ready" and must never auto-execute real orders.
    const maxEdgeBps = cfgCex.maxEdgeBps ?? 300;
    const implausible = Number.isFinite(best.netBps) && Math.abs(best.netBps) > maxEdgeBps;
    return {
      pair: pair.id,
      direction: best.direction,
      dexPx, cexBid: cex.bid, cexAsk: cex.ask,
      netBps: best.netBps,
      profitUsd,
      costBps: totalCostBps,
      dexQuoteAgeSec: Math.round(dexQuoteAgeSec),
      implausible,
      // The guard's threshold is reported as an amount too: a "spread" this
      // large at the trade's own notional is a data artifact (an illiquid
      // direct pool, a stale DEX quote), not money anyone can take.
      implausibleReason: implausible
        ? 'edge ' + fmtQuote(edgeInQuote(Math.abs(best.netBps), notionalUsd, quoteAsset(pair), this.config.solPriceUsd), quoteAsset(pair)) + ' on ' + fmtQuote(notionalUsd / (quoteAsset(pair) === 'SOL' ? (this.config.solPriceUsd ?? 160) : 1), quoteAsset(pair)) + ' — past the ' + fmtQuote(edgeInQuote(maxEdgeBps, notionalUsd, quoteAsset(pair), this.config.solPriceUsd), quoteAsset(pair)) + ' artifact cap, so it is a bad quote rather than a tradable spread'
        : null,
      meetsThreshold: !implausible && best.netBps !== -Infinity && best.netBps >= s.minProfitBps && profitUsd >= s.minProfitUsd,
    };
  }

  _decimals(symbol) {
    return DECIMALS[symbol] ?? 6;
  }
}