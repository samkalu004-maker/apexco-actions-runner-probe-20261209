/**
 * DEX pool discovery — DexScreener as the aggregation layer.
 *
 * What the probes established, and why this file looks the way it does:
 *
 *  - Photon (photon-sol.tinyastro.io) has NO public API. Unauthenticated calls
 *    are answered by a Cloudflare challenge (403), so there is nothing to
 *    integrate: the honest treatment is a deep link per pool/token, which is
 *    what `poolLinks()` returns. Scraping a challenge page is not a strategy.
 *  - Pump.fun, Raydium, Orca and Meteora do not publish a keyless "all pools"
 *    HTTP API either (Raydium and Meteora have program/indexer APIs that need
 *    on-chain derivation). Jupiter already routes ACROSS all of them, so the
 *    executable DEX–DEX edge stays on the Jupiter path the scanner already uses;
 *    this file adds the DISCOVERY that path cannot see — which tokens have pools
 *    on several DEXes at once, how deep each is, and how far their prices are
 *    apart.
 *  - Uniswap is EVM. Its pools are discoverable through DexScreener by chainId,
 *    but there is no EVM wallet or bridge in this bot, so those rows are marked
 *    `tradableHere: false` rather than quietly mixed into the Solana table.
 *
 * Rate limits (DexScreener public): ~300 req/min on the pairs/tokens endpoints,
 * 60/min on profiles/boosts. A cycle that sweeps a few dozen tokens is well
 * inside that, and `DexDiscovery` caches per token so a hot scan loop cannot
 * hammer it.
 */

const BASE = 'https://api.dexscreener.com';

/** Chains worth sweeping. Solana is the only one this bot can execute on. */
export const DEFAULT_CHAINS = ['solana'];
export const EVM_CHAINS = ['ethereum', 'base', 'bsc', 'arbitrum', 'polygon'];

/** Deep links a human can click. Photon is link-only by design (no public API). */
export function poolLinks({ chainId, pairAddress, baseMint, baseSymbol }) {
  const links = {};
  if (pairAddress) links.dexscreener = `https://dexscreener.com/${chainId}/${pairAddress}`;
  if (chainId === 'solana') {
    if (pairAddress) links.photon = `https://photon-sol.tinyastro.io/en/lp/${pairAddress}`;
    if (baseMint) links.pumpfun = `https://pump.fun/coin/${baseMint}`;
    if (baseMint) links.raydium = `https://raydium.io/swap/?inputMint=sol&outputMint=${baseMint}`;
    if (baseMint) links.meteora = `https://app.meteora.ag/tokens/${baseMint}`;
  }
  if (EVM_CHAINS.includes(chainId) && baseMint) links.uniswap = `https://app.uniswap.org/explore/tokens/${chainId}/${baseMint}`;
  return links;
}

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** One normalized pool row from a DexScreener pair object. */
export function normalizePair(p) {
  if (!p?.chainId) return null;
  const priceUsd = n(p.priceUsd);
  return {
    chainId: p.chainId,
    dexId: p.dexId || 'unknown',
    pairAddress: p.pairAddress || null,
    baseMint: p.baseToken?.address || null,
    quoteMint: p.quoteToken?.address || null,
    base: String(p.baseToken?.symbol || '').toUpperCase() || null,
    quote: String(p.quoteToken?.symbol || '').toUpperCase() || null,
    priceUsd,
    priceNative: n(p.priceNative),
    liquidityUsd: n(p.liquidity?.usd),
    volume24hUsd: n(p.volume?.h24),
    txns24h: n(p.txns?.h24?.total),
    change24hPct: n(p.priceChange?.h24),
    fdvUsd: n(p.fdv),
    url: p.url || (p.pairAddress ? `https://dexscreener.com/${p.chainId}/${p.pairAddress}` : null),
    labels: Array.isArray(p.labels) ? p.labels : [],
    observedAt: new Date().toISOString(),
  };
}

export class DexDiscovery {
  /**
   * @param fetchImpl   injectable fetch (tests pass a stub)
   * @param timeoutMs   per-request timeout
   * @param ttlMs       per-token cache TTL (one DexScreener call per token per TTL)
   * @param minLiquidityUsd  pools below this are noise, not opportunities
   */
  constructor({
    fetchImpl = globalThis.fetch,
    timeoutMs = 12_000,
    ttlMs = 5 * 60_000,
    minLiquidityUsd = 20_000,
    chains = DEFAULT_CHAINS,
    rateLimitBackoffMs = 10 * 60_000,
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.ttlMs = ttlMs;
    this.minLiquidityUsd = minLiquidityUsd;
    this.chains = chains;
    this.rateLimitBackoffMs = rateLimitBackoffMs;
    this.cache = new Map(); // mint -> { at, pools }
    this.lastError = null;
    this.requests = 0;
    // Until this timestamp, discovery is backed off after a 429 (see _get).
    this.rateLimitedUntil = 0;
  }

  /** True while the caller should NOT make another DexScreener request. */
  get rateLimited() { return Date.now() < this.rateLimitedUntil; }

  async _get(path) {
    this.requests += 1;
    const res = await this.fetchImpl(`${BASE}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      // A 429 from DexScreener was measured as EGRESS-SPECIFIC: the identical
      // 17-mint request answers 200 from a home IP and 429 from Railway's shared
      // egress pool. Honoring the server's own Retry-After is the difference
      // between a discovery panel that recovers in minutes and one that keeps
      // asking a rate limiter that will not forgive it.
      const err = new Error(`DexScreener ${path} -> HTTP ${res.status}`);
      err.status = res.status;
      const ra = Number(res.headers?.get?.('retry-after'));
      err.retryAfterSec = Number.isFinite(ra) && ra > 0 ? ra : null;
      throw err;
    }
    return res.json();
  }

  /** All pools for a set of token mints (chunked; DexScreener caps at 30/request). */
  async poolsForMints(mints, { chains = this.chains, force = false } = {}) {
    const want = [...new Set(mints.filter(Boolean))];
    const out = new Map();
    // Backed off after a 429: serve the cache (however old) and do NOT ask again.
    // The caller learns why through `rateLimited`/`lastError` instead of watching
    // every token quietly turn into "no pool found".
    if (this.rateLimited) {
      for (const m of want) out.set(m, this.cache.get(m)?.pools || []);
      return out;
    }
    const stale = [];
    for (const m of want) {
      const hit = this.cache.get(m);
      if (!force && hit && Date.now() - hit.at < this.ttlMs) out.set(m, hit.pools);
      else stale.push(m);
    }
    for (let i = 0; i < stale.length; i += 30) {
      const chunk = stale.slice(i, i + 30);
      try {
        const j = await this._get(`/latest/dex/tokens/${chunk.join(',')}`);
        const grouped = new Map(chunk.map((m) => [m, []]));
        for (const raw of j?.pairs || []) {
          const p = normalizePair(raw);
          if (!p) continue;
          if (chains?.length && !chains.includes(p.chainId)) continue;
          for (const addr of [p.baseMint, p.quoteMint]) {
            if (addr && grouped.has(addr)) grouped.get(addr).push(p);
          }
        }
        for (const [m, pools] of grouped) {
          const kept = pools
            .filter((p) => p.liquidityUsd == null || p.liquidityUsd >= this.minLiquidityUsd)
            .sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0));
          this.cache.set(m, { at: Date.now(), pools: kept });
          out.set(m, kept);
        }
        this.lastError = null;
      } catch (e) {
        this.lastError = e?.message || String(e);
        if (e?.status === 429) {
          // Honor Retry-After when the server gives one; otherwise back off long
          // enough that a shared-egress throttle has time to expire.
          this.rateLimitedUntil = Date.now() + (e.retryAfterSec ? e.retryAfterSec * 1000 : this.rateLimitBackoffMs);
        }
        for (const m of chunk) out.set(m, this.cache.get(m)?.pools || []);
      }
    }
    return out;
  }

  /** Free-text search (used to resolve a symbol to candidate mints). */
  async search(query, { chains = this.chains, limit = 20 } = {}) {
    const j = await this._get(`/latest/dex/search?q=${encodeURIComponent(query)}`);
    return (j?.pairs || [])
      .map(normalizePair)
      .filter((p) => p && (!chains?.length || chains.includes(p.chainId)))
      .slice(0, limit);
  }
}

/**
 * Cross-DEX price table for one token.
 *
 * IMPORTANT: this compares POOL prices, not route quotes. Two pools can differ
 * by 40 bps and still offer no executable edge once each pool's fee and the
 * slippage on the size you would actually trade are applied — and Jupiter will
 * usually have chosen the better pool anyway. So rows here are labelled
 * `quote: 'pool'` and are a DISCOVERY signal ("look at this pair"), which is why
 * they carry the pool links and never feed the executable opportunity table.
 */
export function crossDexSpreads(pools, { minGrossBps = 30, base = null } = {}) {
  const solana = pools.filter((p) => p.chainId === 'solana' && p.priceUsd > 0);
  const groups = new Map();
  for (const p of solana) {
    if (base && p.base !== base) continue;
    const key = `${p.base}/${p.quote}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const rows = [];
  for (const [pair, list] of groups) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.priceUsd - b.priceUsd);
    const cheap = sorted[0];
    const rich = sorted[sorted.length - 1];
    if (cheap.dexId === rich.dexId && cheap.pairAddress === rich.pairAddress) continue;
    const grossBps = ((rich.priceUsd - cheap.priceUsd) / cheap.priceUsd) * 10_000;
    rows.push({
      pair,
      base: cheap.base,
      quote: cheap.quote,
      buyDex: cheap.dexId,
      sellDex: rich.dexId,
      buyPool: cheap.pairAddress,
      sellPool: rich.pairAddress,
      buyPriceUsd: cheap.priceUsd,
      sellPriceUsd: rich.priceUsd,
      grossBps: Math.round(grossBps * 10) / 10,
      buyLiquidityUsd: cheap.liquidityUsd,
      sellLiquidityUsd: rich.liquidityUsd,
      volume24hUsd: Math.max(cheap.volume24hUsd || 0, rich.volume24hUsd || 0),
      observedAt: [cheap.observedAt, rich.observedAt].filter(Boolean).sort()[0] || new Date().toISOString(),
      pools: list.length,
      dexes: [...new Set(list.map((p) => p.dexId))],
      quote: 'pool', // discovery-grade, not a route quote
      interesting: grossBps >= minGrossBps,
      links: poolLinks({ chainId: 'solana', pairAddress: rich.pairAddress, baseMint: rich.baseMint, baseSymbol: rich.base }),
    });
  }
  rows.sort((a, b) => b.grossBps - a.grossBps);
  return rows;
}

/**
 * Build the DEX discovery view: for each tracked token, how many pools exist,
 * on which DEXes, the deepest one, and the widest cross-pool gap.
 */
export function dexDiscoveryView(tokens, poolsByMint, { minGrossBps = 30, limit = 60, unavailable = null } = {}) {
  const rows = [];
  const allSpread = [];
  for (const t of tokens) {
    const pools = poolsByMint.get(t.mint) || [];
// With no pools there are two very different stories, and conflating them
    // cost an operator a debugging session: "this token has no pools" and "the
    // pool source was unreachable" look identical unless the cause is carried.
    if (!pools.length) {
      rows.push({
        ...t, pools: 0, dexes: [], topLiquidityUsd: null, spreadBps: null,
        note: unavailable
          ? `pool source unavailable — ${unavailable} (not evidence of no pools)`
          : 'no pool found (or below the liquidity floor)',
        unavailable: Boolean(unavailable),
      });
      continue;
    }
    const spreads = crossDexSpreads(pools, { minGrossBps, base: t.symbol });
    allSpread.push(...spreads);
    const deepest = pools[0];
    rows.push({
      ...t,
      pools: pools.length,
      dexes: [...new Set(pools.map((p) => p.dexId))],
      topLiquidityUsd: deepest.liquidityUsd,
      volume24hUsd: Math.max(...pools.map((p) => p.volume24hUsd || 0)),
      spreadBps: spreads.length ? spreads[0].grossBps : null,
      spread: spreads.length ? { buyDex: spreads[0].buyDex, sellDex: spreads[0].sellDex } : null,
      links: poolLinks({ chainId: deepest.chainId, pairAddress: deepest.pairAddress, baseMint: t.mint, baseSymbol: t.symbol }),
    });
  }
  rows.sort((a, b) => (b.topLiquidityUsd || 0) - (a.topLiquidityUsd || 0));
  allSpread.sort((a, b) => b.grossBps - a.grossBps);
  return {
    tokens: rows.slice(0, limit),
    spreads: allSpread,
    interesting: allSpread.filter((s) => s.interesting),
    scanned: { tokens: tokens.length, withPools: rows.filter((r) => r.pools > 0).length, spreadRows: allSpread.length },
  };
}

/** New-ish pools to consider adding to the pair universe (boosts = new launches). */
export async function latestBoosts(discovery, { limit = 25 } = {}) {
  try {
    const j = await discovery._get('/token-boosts/latest/v1');
    return (j || [])
      .filter((b) => b?.chainId === 'solana')
      .slice(0, limit)
      .map((b) => ({ chainId: b.chainId, tokenAddress: b.tokenAddress, url: b.url, links: poolLinks({ chainId: b.chainId, baseMint: b.tokenAddress }) }));
  } catch (e) {
    discovery.lastError = e?.message || String(e);
    return [];
  }
}
