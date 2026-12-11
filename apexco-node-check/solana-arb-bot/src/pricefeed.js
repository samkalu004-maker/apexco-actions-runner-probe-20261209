/**
 * Open-API price feed: regular fresh prices + a reference-grade DEX↔CEX basis.
 *
 * WHY THIS EXISTS — two gaps the existing paths leave:
 *
 *  1. The executable DEX board only prices a pair when the budget-rotated
 *     Jupiter ladder reaches it, so a pair the rotation has not visited lately
 *     shows "no DEX quote yet" — no price, no edge, nothing. This feed pulls
 *     USD prices for EVERY tracked mint on its own cadence (60s default),
 *     independent of the quote budget, so the board always has a fresh number.
 *  2. The DEX↔CEX comparison (`_scanCex`) talks to Binance only. The books
 *     where Solana alts actually sit — MEXC, Gate.io — were not in the sweep,
 *     so a real cross-venue basis never showed up as profit.
 *
 * SOURCES (all keyless — researched and probed live, 200s from this host):
 *
 *  - **GeckoTerminal** `GET /api/v2/simple/networks/solana/token_price/{mints}`
 *    — batched USD prices across many mints in ONE request, no key. Public
 *    limit is ~10 req/min, so the client chunks and spaces its calls.
 *  - **Jupiter Price v3** (`lite-api.jup.ag`, keyless) — the per-cycle prices
 *    the scan already fetches (`_lastPrices`), used as the fallback/second
 *    source so one flaky provider never blanks the feed.
 *  - **DexScreener** — already wired as the pool-discovery sweeper
 *    (`discovery.js`); its cross-pool spreads are folded into hints below.
 *  - **CEX books** — the venue sweep's own rows (`venues.js`, now incl.
 *    MEXC + Gate.io), keyed by each venue's real taker fee.
 *
 * Rejected after research: Birdeye (X-API-KEY required), Moralis (no
 * self-serve free plan), DEXTools (paid), DexGuru (no Solana), Photon (no
 * API — Cloudflare challenge, deep links only).
 *
 * THE RULE THAT MAKES THIS SAFE: everything in here is REFERENCE-grade. A
 * Gecko mid price is not a route quote — the row can say "here is a fresh
 * price and here is the arithmetic", it can prioritise a pair for the real
 * ladder (`feedHints` → SignalBook → rotation boost), but it NEVER feeds the
 * executable opportunity table and never authorises a trade. Trades still go
 * through Jupiter route quotes and the snipe gate, unchanged.
 *
 * Dependency-free (global fetch only); the math is exported as pure functions
 * so the smoke suite can drive it from fixtures.
 */
import { SignalError } from './signals.js';
import { STABLE_QUOTES } from './cexarb.js';

/** Signal sources this module produces. */
export const FEED_SOURCE = {
  PRICE: 'pricefeed',
  POOL: 'dexscreener',
};

const n = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * GeckoTerminal price client — keyless, batched, self-pacing.
 *
 *   GET https://api.geckoterminal.com/api/v2/simple/networks/solana/token_price/{mint1,mint2,…}
 *   -> { data: { attributes: { token_prices: { "<mint>": "<usd price>" } } } }
 *
 * One request covers the whole tracked universe (chunked at 30 mints), the
 * public tier allows ~10 req/min so calls are spaced by `minIntervalMs`, and
 * a rate-limit answer is served from the last good snapshot instead of being
 * retried into the floor. Errors never throw out of `prices()` — the caller
 * always gets a map (possibly empty/stale) plus `lastError` for the board.
 */
export class GeckoTerminalClient {
  constructor({
    baseUrl = 'https://api.geckoterminal.com/api/v2',
    timeoutMs = 12_000,
    minIntervalMs = 6_500,
    chunk = 30,
    cacheTtlMs = 5 * 60_000,
    fetchImpl = null,
  } = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = Number(timeoutMs) || 12_000;
    this.minIntervalMs = Number(minIntervalMs) || 6_500;
    this.chunk = Number(chunk) || 30;
    this.cacheTtlMs = Number(cacheTtlMs) || 5 * 60_000;
    this.fetchImpl = fetchImpl ?? ((...a) => fetch(...a));
    this.calls = 0;
    this.lastAt = null;      // last attempt (ISO)
    this.lastOkAt = null;    // last GOOD snapshot (epoch ms)
    this.lastError = null;
    this.rateLimitedUntil = 0;
    this._nextAt = 0;
    this._cache = new Map(); // mint -> usd price from the last good snapshot
  }

  /** True while a 429/Retry-After window says "do not ask yet". */
  get rateLimited() { return Date.now() < this.rateLimitedUntil; }

  async _one(chunk) {
    const url = `${this.baseUrl}/simple/networks/solana/token_price/${chunk.join(',')}`;
    const res = await this.fetchImpl(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const err = new SignalError(`GeckoTerminal HTTP ${res.status}`, { status: res.status, source: FEED_SOURCE.PRICE });
      const ra = Number(res.headers?.get?.('retry-after'));
      err.retryAfterSec = Number.isFinite(ra) && ra > 0 ? ra : null;
      throw err;
    }
    const j = await res.json();
    const attrs = j?.data?.attributes?.token_prices;
    if (!attrs || typeof attrs !== 'object') throw new SignalError('GeckoTerminal: response carried no token_prices map', { source: FEED_SOURCE.PRICE });
    const out = {};
    for (const [mint, px] of Object.entries(attrs)) {
      const v = n(px);
      if (v != null && v > 0) out[mint] = v;
    }
    return out;
  }

  /**
   * USD prices for `mints`. Always resolves:
   *   { map, at, stale } — `stale: true` means this is the last good snapshot
   *   (rate-limited or failing), with its own `at`.
   * Never throws; `lastError` carries the reason for the dashboard.
   */
  async prices(mints) {
    const want = [...new Set((mints ?? []).filter(Boolean))];
    if (!want.length) return { map: {}, at: Date.now(), stale: false };
    const now = Date.now();
    if (now < this._nextAt) await new Promise((r) => setTimeout(r, Math.min(this._nextAt - now, this.minIntervalMs)));
    // Rate-limited: serve the snapshot rather than hammering a limiter.
    if (this.rateLimited && this.lastOkAt && now - this.lastOkAt < this.cacheTtlMs) {
      return { map: Object.fromEntries(this._cache), at: this.lastOkAt, stale: true };
    }
    const merged = {};
    let ok = true;
    let firstErr = null;
    for (let i = 0; i < want.length; i += this.chunk) {
      const piece = want.slice(i, i + this.chunk);
      this._nextAt = Date.now() + this.minIntervalMs;
      try {
        this.calls++;
        Object.assign(merged, await this._one(piece));
      } catch (e) {
        ok = false;
        firstErr = firstErr ?? e;
        if (e?.status === 429) {
          this.rateLimitedUntil = Date.now() + (e.retryAfterSec ? e.retryAfterSec * 1000 : 60_000);
        }
        break; // one failed chunk: keep what we have, report below
      }
    }
    this.lastAt = new Date().toISOString();
    if (ok) {
      this.lastOkAt = Date.now();
      this.lastError = null;
      for (const [m, px] of Object.entries(merged)) this._cache.set(m, px);
      return { map: merged, at: this.lastOkAt, stale: false };
    }
    this.lastError = String(firstErr?.message ?? firstErr).slice(0, 160);
    // Degrade to the last good snapshot if it is still within TTL.
    if (this.lastOkAt && Date.now() - this.lastOkAt < this.cacheTtlMs && this._cache.size) {
      return { map: Object.fromEntries(this._cache), at: this.lastOkAt, stale: true };
    }
    return { map: merged, at: Date.now(), stale: true };
  }
}

/**
 * Pick a per-mint reference price: Gecko first, Jupiter's per-cycle prices as
 * the fallback. A source only wins while its snapshot is fresh — a 10-minute-
 * old price displayed as "live" is exactly the lie this feed exists to avoid.
 *
 * @param {object} o
 * @param {string[]} o.mints
 * @param {object} o.gecko    mint -> usd (GeckoTerminal)
 * @param {number}  o.geckoAt epoch ms of that snapshot
 * @param {object} o.jupiter  mint -> usd (`_lastPrices`, mint-keyed)
 * @param {number}  o.jupiterAt epoch ms of the Jupiter fetch
 * @param {number}  [o.maxAgeMs]
 * @returns {Map<string, { usd: number, source: string, at: number }|null>}
 */
export function resolvePrices({ mints, gecko = {}, geckoAt = 0, jupiter = {}, jupiterAt = 0, now = Date.now(), maxAgeMs = 180_000 }) {
  const out = new Map();
  for (const m of mints ?? []) {
    const g = n(gecko?.[m]);
    if (g != null && g > 0 && geckoAt && now - geckoAt <= maxAgeMs) {
      out.set(m, { usd: g, source: 'geckoterminal', at: geckoAt });
      continue;
    }
    const j = n(jupiter?.[m]);
    if (j != null && j > 0 && jupiterAt && now - jupiterAt <= maxAgeMs) {
      out.set(m, { usd: j, source: 'jupiter', at: jupiterAt });
      continue;
    }
    out.set(m, null);
  }
  return out;
}

/**
 * THE MATH: one reference row per pair — fresh DEX price against the best
 * stable-quoted CEX book, both directions, each side charged its real fees.
 *
 * Pure: inputs in, rows out, no fetch/config/clock of its own (fixtures drive
 * it in the smoke suite). A row is REFERENCE-grade by construction and says so
 * (`reference: true`); it may never enter the executable table.
 *
 * @param {object} o
 * @param {Array<{id,base,quote,sizeUsd}>} o.pairs    enabled pairs (size in USD)
 * @param {Map<string,{usd,source,at}>|null} o.prices per-mint price (from resolvePrices)
 * @param {Array} o.statuses      raw venue statuses from fetchVenueTickers (rows + feeBps)
 * @param {number} o.priceAt      epoch ms of the price snapshot (age column)
 * @param {number} o.bookAt       epoch ms of the venue sweep (age column)
 * @param {object} o.cfg          { maxEdgeBps, maxPriceAgeSec, maxBookAgeSec, executionBufferBps, estPriorityFeeLamports }
 * @param {number} o.solPriceUsd  for the priority-fee bps term
 * @returns {Array} rows, one per pair (priced ones carry netBps/direction)
 */
export function buildPriceRows({ pairs = [], prices = null, statuses = [], priceAt = 0, bookAt = 0, cfg = {}, solPriceUsd = 0, now = Date.now() }) {
  const maxEdgeBps = Number(cfg.maxEdgeBps) > 0 ? Number(cfg.maxEdgeBps) : 300;
  const maxPriceAgeSec = Number(cfg.maxPriceAgeSec) > 0 ? Number(cfg.maxPriceAgeSec) : 180;
  const maxBookAgeSec = Number(cfg.maxBookAgeSec) > 0 ? Number(cfg.maxBookAgeSec) : 240;
  const bufferBps = Number.isFinite(Number(cfg.executionBufferBps)) ? Number(cfg.executionBufferBps) : 8;
  const prioLamports = Number(cfg.estPriorityFeeLamports) > 0 ? Number(cfg.estPriorityFeeLamports) : 30_000;
  const priceAgeSec = priceAt ? Math.round((now - priceAt) / 1000) : null;
  const bookAgeSec = bookAt ? Math.round((now - bookAt) / 1000) : null;

  const rows = [];
  for (const p of pairs ?? []) {
    const row = {
      pair: p.id, base: p.base, quote: p.quote,
      sizeUsd: Number(p.sizeUsd) || 0,
      dexPx: null, dexSource: null, priceAgeSec,
      cexVenue: null, cexSymbol: null, cexBid: null, cexAsk: null, cexFeeBps: null,
      cexBidVenue: null, cexAskVenue: null,
      direction: null, grossBps: null, netBps: null, costBps: null, profitUsd: null,
      netBpsBuyDexSellCex: null, netBpsBuyCexSellDex: null,
      implausible: false, meetsHint: false,
      bookAgeSec, reference: true, reason: null, at: new Date(now).toISOString(),
    };
    rows.push(row);

    // ---- the DEX side: a fresh reference price, or nothing ----
    const px = prices instanceof Map ? prices.get(p.mint ?? '') : null;
    if (!px || !(px.usd > 0)) { row.reason = 'no fresh DEX reference price for this mint'; continue; }
    if ((now - px.at) / 1000 > maxPriceAgeSec) { row.reason = `DEX reference price is ${Math.round((now - px.at) / 1000)}s old (> ${maxPriceAgeSec}s)`; continue; }
    row.dexPx = px.usd;
    row.dexSource = px.source;

    // ---- the CEX side: best stable-quoted bid/ask across every venue ----
    if (bookAgeSec != null && bookAgeSec > maxBookAgeSec) {
      row.reason = `venue books are ${bookAgeSec}s old (> ${maxBookAgeSec}s) — waiting for the next sweep`;
      continue;
    }
    let bid = null;
    let ask = null;
    for (const st of statuses ?? []) {
      if (!st?.ok) continue;
      for (const r of st.rows ?? []) {
        if (r.base !== p.base || !STABLE_QUOTES.includes(r.quote)) continue;
        if (!(r.bid > 0) || !(r.ask > 0)) continue;
        if (!bid || r.bid > bid.bid) bid = { ...r, feeBps: st.feeBps, label: st.label };
        if (!ask || r.ask < ask.ask) ask = { ...r, feeBps: st.feeBps, label: st.label };
      }
    }
    if (!bid || !ask) { row.reason = `no stable-quoted CEX book lists ${p.base}`; continue; }
    row.cexVenue = bid.label ?? bid.venue;
    row.cexBidVenue = bid.label ?? bid.venue;
    row.cexAskVenue = ask.label ?? ask.venue;
    row.cexSymbol = bid.venueSymbol ?? null;
    row.cexBid = bid.bid;
    row.cexAsk = ask.ask;
    row.cexFeeBps = ask.feeBps; // shown for the direction the row leads with

    // ---- economics: both directions, each leg charged its own cost ----
    const sizeUsd = row.sizeUsd > 0 ? row.sizeUsd : 0;
    const prioBps = sizeUsd > 0 && Number(solPriceUsd) > 0
      ? ((prioLamports / 1e9) * Number(solPriceUsd)) / sizeUsd * 10_000
      : 0;
    const dexCostBps = bufferBps + prioBps;
    const grossA = ((bid.bid - px.usd) / px.usd) * 10_000;           // buy DEX, sell CEX
    const netA = grossA - dexCostBps - bid.feeBps;
    const grossB = ((px.usd - ask.ask) / ask.ask) * 10_000;          // buy CEX, sell DEX
    const netB = grossB - dexCostBps - ask.feeBps;
    row.netBpsBuyDexSellCex = Number(netA.toFixed(2));
    row.netBpsBuyCexSellDex = Number(netB.toFixed(2));
    const best = netA >= netB
      ? { direction: 'buy-dex-sell-cex', gross: grossA, net: netA, fee: bid.feeBps, venue: row.cexBidVenue }
      : { direction: 'buy-cex-sell-dex', gross: grossB, net: netB, fee: ask.feeBps, venue: row.cexAskVenue };
    row.direction = best.direction;
    row.grossBps = Number(best.gross.toFixed(2));
    row.netBps = Number(best.net.toFixed(2));
    row.costBps = Number((dexCostBps + best.fee).toFixed(2));
    row.cexFeeBps = best.fee;
    row.cexVenue = best.venue;
    row.profitUsd = Number(((best.net / 10_000) * sizeUsd).toFixed(6));
    // Same artifact cap as the executable paths: a reference "edge" past this
    // is a stale price or a mismatched book, never money anyone can take.
    row.implausible = Math.abs(best.net) > maxEdgeBps;
    if (row.implausible) row.reason = `edge past the ${maxEdgeBps} bps artifact cap — bad reference price or book, not a spread`;
  }
  rows.sort((a, b) => {
    const av = a.implausible ? -1e9 : (a.netBps ?? -1e9);
    const bv = b.implausible ? -1e9 : (b.netBps ?? -1e9);
    return bv - av;
  });
  return rows;
}

/**
 * Rows -> SignalBook hints (rotation priority ONLY).
 *
 * The hint carries the base MINT, not just a ticker, so identity survives a
 * bad symbol split — same rule the other providers follow. IDs are stable per
 * (pair, direction, venue): re-delivering the same standing basis refreshes
 * nothing and cannot spam the alert router (its cooldown keys off the id).
 *
 * @param {Array} rows     from buildPriceRows
 * @param {object} o       { mints: {SYMBOL: mint}, minNetBps, ttlMs, now }
 * @returns {Array} normalized hint rows for signalBook.ingest
 */
export function feedHints(rows, { mints = {}, minNetBps = 15, ttlMs = 5 * 60_000, now = Date.now() } = {}) {
  const out = [];
  for (const r of rows ?? []) {
    if (r.implausible || r.reason) continue;
    const net = Number(r.netBps);
    if (!Number.isFinite(net) || net < minNetBps) continue;
    const mint = mints[r.base] ?? null;
    const buyDex = r.direction === 'buy-dex-sell-cex';
    out.push({
      id: `feed:${r.pair}:${r.direction}:${r.cexVenue ?? 'cex'}`,
      source: FEED_SOURCE.PRICE,
      kind: 'spot-spread',
      symbol: `${r.base}/${r.quote ?? ''}`,
      base: r.base,
      quote: r.quote ?? null,
      buyMint: mint,
      sellMint: mint,
      mints: { buy: mint ? [mint] : [], sell: mint ? [mint] : [] },
      // "DEX (ref)" is honest: the far leg is the reference price, not a
      // quoted route — the operator can see at a glance this is a hint row.
      buyVenue: buyDex ? 'DEX (ref)' : (r.cexVenue ?? 'CEX'),
      sellVenue: buyDex ? (r.cexVenue ?? 'CEX') : 'DEX (ref)',
      profitPct: Number((net / 100).toFixed(4)),
      volumeUsd: null,
      at: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    });
  }
  return out;
}

/**
 * DexScreener cross-pool spreads -> hints, for the SAME rotation boost.
 *
 * Pool prices are discovery-grade (two pools 40 bps apart can still net zero
 * after fees) — which is exactly why these are HINTS: they change which pair
 * the executable ladder prices first, never whether a trade happens. The
 * executable table stays untouched, as it always was.
 *
 * @param {Array} spreads   from discovery.crossDexSpreads
 * @param {object} o        { mints, minGrossBps, ttlMs, now }
 */
export function poolHints(spreads, { mints = {}, minGrossBps = 30, ttlMs = 5 * 60_000, now = Date.now() } = {}) {
  const out = [];
  for (const s of spreads ?? []) {
    if (!s?.interesting && !(Number(s.grossBps) >= minGrossBps)) continue;
    const mint = mints[s.base] ?? null;
    out.push({
      id: `pool:${s.pair}:${s.buyPool}>${s.sellPool}`,
      source: FEED_SOURCE.POOL,
      kind: 'spot-spread',
      symbol: String(s.pair ?? ''),
      base: s.base,
      quote: s.quote ?? null,
      buyMint: mint,
      sellMint: mint,
      mints: { buy: mint ? [mint] : [], sell: mint ? [mint] : [] },
      buyVenue: s.buyDex ?? 'dex',
      sellVenue: s.sellDex ?? 'dex',
      // Gross pool gap, honestly labelled: pool price ≠ route price, which is
      // why it prioritises a pair instead of sizing a trade.
      profitPct: Number((Number(s.grossBps) / 100).toFixed(4)),
      volumeUsd: s.volume24hUsd ?? null,
      at: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
    });
  }
  return out;
}
