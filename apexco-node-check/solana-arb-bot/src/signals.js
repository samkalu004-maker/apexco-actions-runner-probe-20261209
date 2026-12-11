// External signal provider (open API, CoinGecko)
// ------------------------------------------------
// CoinGecko is free and requires no API key. It returns top gainers/losers
// for rotation priority only — it never executes trades. The bot owns the
// trade path end to end.
export const SOURCE = {
  COINGECKO: 'coingecocko',
};

export const SOURCE_NAMES = {
  COINGECKO: 'coingecocko',
};

/** A signal error: carries an error message and metadata.
 * Used by the signal pipeline so handlers can distinguish
 * a benign provider outage from a fatal misconfiguration.
 */
export class SignalError extends Error {
  constructor(message, { source = null } = {}) {
    super(message);
    this.name = 'SignalError';
    this.source = source;
  }
}

/**
 * SignalBook: in-memory hint storage for the open signal provider.
 * 
 * Holds scored signals (pool-detection and price-movement hints) from
 * the open CoinGecko source, with per-pair boost scoring for rotation.
 * 
 * Only the DEX↔CEX executable path writes to the hint table. The signal
 * provider (CoinGecko) feeds hints; the bot rotates by boost score.
 */
export class SignalBook {
  constructor({ maxEntries = 400 } = {}) {
    this.rows = [];
    this.max = maxEntries;
  }

  ingest(source, rows) {
    // 1. score each new row by kind (pure heuristic for CoinGecko)
    const now = Date.now();
    const scored = rows.map((r) => ({
      ...r,
      source,
      ts: now,
      boost: this._baseBoost(r),
    }));
    // 2. drop stale rows (> TTL) and cap the table
    this.rows = this.rows
      .filter((h) => now - h.ts < (300_000 || 5 * 60_000))
      .concat(scored)
      .slice(-this.max);
    return { added: scored.length };
  }

  _baseBoost(row) {
    // CoinGecko tops gainers/losers only — give higher boost to strong 24h
    // moves. The DEX↔CEX executable path later folds these into rotation.
    const change = Number(row.change24h ?? row.price_change_24h ?? 0);
    if (Number.isFinite(change)) {
      const pct = Math.abs(change) / 100;
      return Math.min(0.9, 0.4 + pct * 2);
    }
    // Pool/feed hints all have a profitPct; fall back to that path.
    const pct2 = Number(row.profitPct);
    if (Number.isFinite(pct2) && pct2 > 0) {
      return Math.min(0.9, 0.4 + pct2 * 2);
    }
    return 0.1;
  }

  /**
   * Find the best pair for the rotation from the current hint table.
   * Returns the pair record with an attached .boost score.
   */
  boostFor(pair, now = Date.now()) {
    let best = null;
    let bestScore = -Infinity;
    for (const h of this.rows) {
      if (h.pair !== pair.id) continue;
      // simple boost: prefer recent, higher-priced-move, higher liquidity
      const age = now - h.ts;
      const ageW = Math.max(0, 60_000 - age) / 60_000;
      const boostScore = h.boost * (0.4 + 0.6 * ageW);
      if (boostScore > bestScore) {
        bestScore = boostScore;
        best = h;
      }
    }
    return best ? { pair, boost: bestScore, hint: best } : null;
  }

  /**
   * Compact dashboard view of the hint table.
   * 
   * Rows come from different providers that store the same logical signal under
   * different field names (symbol vs pair, profitPct/volumeUsd/at vs route/edge).
   * The view normalizes them onto a single shape the dashboard renders, so neither
   * the CoinGecko screener nor the DEX/CEX feed previews come back null.
   */
  view() {
    return this.rows.map((h) => {
      const symbol = h.symbol ?? h.pair ?? null;
      return {
        pair: symbol,
        kind: h.kind ?? 'unknown',
        source: h.source ?? null,
        route: h.symbol ? `${symbol} → USD` : null,
        edge: h.price != null ? String(h.price) : null,
        boost: h.boost ?? 0,
        ts: h.ts,
        // Extra context the dashboard can show: 24h move, $ value, 24h volume
        change24h: h.change24h ?? null,
        price: h.price ?? null,
        marketCap: h.marketCap ?? null,
        profitPct: h.profitPct ?? null,
        volumeUsd: h.volumeUsd ?? null,
        at: h.at ?? null,
        expiresAt: h.expiresAt ?? null,
      };
    });
  }
}

// Open market signal structure:
// - Tracks top gainers/losers from CoinGecko
// - Used for rotation prioritisation only, NOT trade execution
// - Cadence: every N seconds (configurable, default 300s)
// - Min profit threshold: configurable bps

// CoinGecko market chart data endpoint:
//   /coins/markets vs usd?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=false

// Signal structure from open scanner:
// { id, symbol, name, price_change_24h, current_price, market_cap }

// The signal book ingest accepts these — no closed-source key required.

// ---------------------------------------------------------------------------
// COINGECKO SIGNAL CLASS
// ---------------------------------------------------------------------------
export class CoingecockoSignal {
  constructor({ apiKey = '', timeoutMs = 15_000 } = {}) {
    // A key is optional, but the shared free tier is rate-limited per IP and a
    // hosting platform's egress IP is shared with every other bot on it.
    this.apiKey = String(apiKey || '').trim();
    // A paid key (`CG-...`) must go to the pro host with its own header; a free
    // demo key uses the public host with the demo header.
    const isPro = this.apiKey.startsWith('CG-');
    this.baseUrl = isPro
      ? 'https://pro-api.coingecko.com/api/v3'
      : 'https://api.coingecko.com/api/v3';
    this.keyHeader = isPro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    this.timeoutMs = timeoutMs;
    this.configured = this.apiKey.length > 0 || true; // free tier always works
    this.everySec = 300; // 5 minutes default poll cadence
    this._lastError = null;
    this._lastOkAt = 0;
    // Last good rows. A 429 is not a reason to blank the screener: serve the
    // previous snapshot (flagged stale) and keep the card populated until the
    // quota resets.
    this._cache = { rows: [], at: 0 };
    // Which source actually produced the current rows ('coingecko' | 'binance').
    this._source = null;
  }

  // Latest provider health snapshot (consumed by the dashboard's status line).
  health() {
    const now = Date.now();
    return {
      configured: true,
      ok: this._lastOkAt > now - 5 * 60_000,
      lastOkAt: this._lastOkAt ? new Date(this._lastOkAt).toISOString() : null,
      lastError: this._lastError ?? null,
      source: this._source,
      keyed: this.apiKey.length > 0,
      stale: this._source === 'cache',
      cachedAt: this._cache.at ? new Date(this._cache.at).toISOString() : null,
    };
  }

  // Fetch top gainers/losers from CoinGecko, with retry on rate-limit / server
  // errors. The free tier is generous but cloud egress (e.g. Render) can hit
  // intermittent 429/503s, so a single hiccup must not empty the screener for 5
  // minutes. Transient failures still emit `signal-error` once, but the next
  // poll retries instead of staying dead until the cadence rolls around.
  async fetchSignals() {
    const url = new URL(`${this.baseUrl}/coins/markets`);
    url.searchParams.set('vs_currency', 'usd');
    url.searchParams.set('order', 'market_cap_desc');
    url.searchParams.set('per_page', '100');
    url.searchParams.set('page', '1');
    url.searchParams.set('sparkline', 'false');
    url.searchParams.set('price_change_percentage', '24h');

    let body;
    try {
      body = await this._get(url.toString());
      if (!body || !Array.isArray(body)) throw new Error('CoinGecko returned no rows');
    } catch (e) {
      // Degrade instead of blanking: a keyless mirror first, then the last
      // good snapshot. CoinGecko being rate-limited says nothing about the
      // market, and an empty screener reads on the dashboard as "broken bot".
      const fallback = await this._fetchFallback().catch(() => null);
      if (fallback && fallback.length) {
        this._source = 'binance';
        this._cache = { rows: fallback, at: Date.now() };
        this._lastOkAt = Date.now();
        this._lastError = `CoinGecko unavailable (${String(e.message || e).slice(0, 60)}) — using Binance mover feed (${this._fallbackHost ?? 'binance'})`;
        return fallback;
      }
      if (this._cache.rows.length) {
        this._source = 'cache';
        return this._cache.rows;
      }
      throw e;
    }

    // Return top signals based on 24h price change.
    // Rows are normalized to the same hint shape the rest of the app expects
    // (pair/symbol/price/change24h/marketCap fields the dashboard view and
    // the glossary helpers render) so the table is never all-null again.
    const rows = body
      .filter((c) => typeof c.price_change_24h === 'number')
      .sort((a, b) => Math.abs(b.price_change_24h) - Math.abs(a.price_change_24h))
      .slice(0, 20); // Top 20 by magnitude of 24h change

    const normalized = rows.map((c) => {
      const id = String(c.id ?? '');
      const base = String(c.symbol ?? '').toUpperCase();
      // CoinGecko returns BOTH fields when price_change_percentage=24h is requested:
      //   price_change_24h              = USD delta  (e.g. BTC -432.06 on a $74k price)
      //   price_change_percentage_24h   = percent    (e.g. BTC -0.578%)
      // The dashboard's signals card shows `change24h` as a percent move, so use the
      // percentage field as the primary number. Keep the USD delta as `changeUsd` so a
      // richer card can still show the dollar move, but never present the USD delta as a %.
      const pct = Number(c.price_change_percentage_24h ?? c.price_change_24h ?? 0);
      const usd = Number(c.price_change_24h ?? 0);
      return {
        id: `coingecocko:${id}`,
        pair: base,
        kind: 'gainer-loser',
        source: SOURCE.COINGECKO,
        symbol: base,
        name: String(c.name ?? ''),
        price: Number(c.current_price) || null,
        change24h: Number.isFinite(pct) ? pct : null,
        changeUsd: Number.isFinite(usd) ? usd : null,
        marketCap: Number(c.market_cap) || null,
        volumeUsd: Number(c.total_volume) || null,
      };
    });
    // Remember the good snapshot so a later 429 can be served from it.
    if (normalized.length) this._cache = { rows: normalized, at: Date.now() };
    return normalized;
  }

  /**
   * Keyless fallback mover feed.
   *
   * Binance's 24h ticker is public, needs no key, and is not subject to the
   * per-IP anonymous quota that 429s CoinGecko on a shared hosting egress. It
   * returns the same two numbers the screener needs — 24h percent move and last
   * price — for every USDT market in one request, so it can stand in whenever
   * CoinGecko refuses. The bot already talks to Binance for its CEX leg, so this
   * adds no new dependency or vendor.
   *
   * The host matters. api.binance.com geo-blocks US egress with HTTP 451, which
   * is exactly what Render runs on — a fallback pinned to that host 451s there
   * and the screener stays empty, i.e. the fallback would only ever have worked
   * on a developer's machine. `data-api.binance.vision` is Binance's own
   * public market-data host (no account, no region lock) and `api.binance.us`
   * serves the same /api/v3/ticker/24hr shape, so walk the list and take the
   * first that answers. All speak the identical schema.
   */
  async _fetchFallback() {
    const HOSTS = [
      'https://data-api.binance.vision', // public data host, not region-locked
      'https://api.binance.us',          // US-licensed mirror of the same API
      'https://api.binance.com',         // fine from regions Binance serves directly
    ];
    let body = null;
    const errors = [];
    for (const host of HOSTS) {
      try {
        const res = await fetch(`${host}/api/v3/ticker/24hr`, {
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: { 'User-Agent': 'ApexcoBot/1.0' },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const parsed = await res.json();
        if (!Array.isArray(parsed)) throw new Error('no ticker array');
        body = parsed;
        this._fallbackHost = new URL(host).host;
        break;
      } catch (e) {
        errors.push(`${new URL(host).host}: ${String(e.message || e).slice(0, 40)}`);
      }
    }
    if (!body) throw new Error(`Binance ticker feed unreachable (${errors.join(' · ')})`);

    // Leveraged tokens (BTCUPUSDT, ETHDOWNUSDT) and non-USD quotes are noise
    // here: they are not spot markets and are not in the pair catalog anyway.
    const LEVERAGED = /(UP|DOWN|BULL|BEAR)USDT$/;
    const rows = body
      .filter((t) => typeof t.symbol === 'string'
        && t.symbol.endsWith('USDT')
        && !LEVERAGED.test(t.symbol)
        && Number(t.quoteVolume) > 5_000_000)
      .map((t) => {
        const pct = Number(t.priceChangePercent);
        const price = Number(t.lastPrice);
        const pctOk = Number.isFinite(pct);
        // Dollar move derived from the percent so the two agree with each other.
        const usd = Number.isFinite(price) && pctOk ? price - price / (1 + pct / 100) : null;
        return {
          id: `binance:${t.symbol}`,
          pair: t.symbol.slice(0, -4),
          kind: 'gainer-loser',
          source: 'binance',
          symbol: t.symbol.slice(0, -4),
          name: t.symbol.slice(0, -4),
          price: Number.isFinite(price) ? price : null,
          change24h: pctOk ? pct : null,
          changeUsd: Number.isFinite(usd) ? usd : null,
          marketCap: null,
          volumeUsd: Number(t.quoteVolume) || null,
        };
      })
      .filter((r) => r.price != null && r.change24h != null)
      .sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h))
      .slice(0, 20);

    if (!rows.length) throw new Error('Binance ticker produced no rows');
    return rows;
  }

  // Internal GET with retry on transient CoinGecko errors (429 rate-limit,
  // 503/5xx server errors). A 400/401/403/404 is a real rejection and throws
  // immediately. Between retries the function backs off with jittered sleeps so
  // a thundering-herd of polled bots does not hammer the same endpoint.
  async _get(urlStr) {
    const fetch = globalThis.fetch;
    const tried = [];
    for (let attempt = 0;; attempt++) {
      const headers = {
        // CoinGecko free tier does not require a key, but identifying the
        // caller reduces the chance of an anonymous-IP block.
        'User-Agent': 'ApexcoBot/1.0',
      };
      // With a key, the request is charged to the key's own quota instead of the
      // shared anonymous per-IP bucket — the whole point of the keyed path.
      if (this.apiKey) headers[this.keyHeader] = this.apiKey;

      const res = await fetch(urlStr, {
        signal: AbortSignal.timeout(this.timeoutMs),
        headers,
      });
      if (res.ok) {
        this._lastError = null;
        this._lastOkAt = Date.now();
        this._source = 'coingecko';
        return res.json();
      }
      const status = res.status;
      tried.push(status);
      // Hard failures: do not retry.
      if (status === 400 || status === 401 || status === 403 || status === 404 || status === 422) {
        this._lastError = `CoinGecko ${status}`;
        this._lastOkAt = 0;
        throw new Error(`CoinGecko ${status}`);
      }
      // A 429 on the ANONYMOUS tier is a per-IP block, not a hiccup: backing off
      // 2s then 6s and asking again from the same IP just delays the fallback by
      // 8s and gets the same answer. Fail fast and let the caller switch source.
      // With a key the quota is ours, so a 429 there is worth a retry.
      if (status === 429 && !this.apiKey && attempt === 0) {
        this._lastError = 'CoinGecko 429 (anonymous IP quota)';
        this._lastOkAt = 0;
        throw new Error('CoinGecko 429 (anonymous IP quota)');
      }
      // Retryable: 429 (rate limit) or 5xx (transient server error).
      if (status === 429 || status >= 500) {
        if (attempt >= 2) {
          this._lastError = `CoinGecko ${status} (after ${tried.length} tries)`;
          this._lastOkAt = 0;
          throw new Error(`CoinGecko ${status}`);
        }
        // Exponential backoff with jitter: 2s, 6s, then give up.
        const base = 2000 * 2 ** attempt;
        const jitter = Math.floor(Math.random() * 1000);
        await new Promise((r) => setTimeout(r, base + jitter));
        continue;
      }
      // Anything else (e.g. 408, network reset): retry once.
      if (attempt >= 1) {
        this._lastError = `CoinGecko ${status} (after ${tried.length} tries)`;
        this._lastOkAt = 0;
        throw new Error(`CoinGecko ${status}`);
      }
      await new Promise((r) => setTimeout(r, 2000 + Math.floor(Math.random() * 1000)));
    }
  }
}

// ---------------------------------------------------------------------------
// SIGNAL BOOK INTEGRATION
// ---------------------------------------------------------------------------
// The signal book uses the same ingest() interface, now fed by the open
// CoinGecko provider. Source mapping:
//
//   SOURCE.COINGECKO -> 'coingecocko'
//
// ingest() returns { added, total } unchanged.


// ---------------------------------------------------------------------------
// SIGNAL POLLER (injected into Bot)
// ---------------------------------------------------------------------------
// Polls the open signal provider at the configured cadence and ingests the
// rows. Replaces the closed-source scanners entirely.

export async function pollOpenSignals(bot, config) {
  const sigConfig = config.signals || {};
  // Default to the open, keyless provider even when the config is sparse — a
  // missing openProvider must not silently turn the screener off.
  const provider = ((sigConfig.openProvider || 'coingecocko').toString() || 'coingecocko').toLowerCase();

  let signalClass;
  let sourceKey;

  switch (provider) {
    case 'coingecocko':
      signalClass = CoingecockoSignal;
      sourceKey = 'coingecocko';
      break;
    default:
      // Fallback: no provider configured
      bot.emit({ type: 'signal-error', source: 'open-signals', error: `Unknown open provider: ${provider}` });
      return;
  }

  const instance = new signalClass({ apiKey: sigConfig.coingeckoApiKey });
  const everySec = sigConfig.everySec || 300;

  // Track the live provider on the bot so the dashboard can show "CoinGecko: OK / fetching / rate-limited / error".
  if (instance.health) {
    bot._signalProviderHealth = () => instance.health();
  }

  // Recurring poll (simple setInterval; the bot's main loop handles cleanup).
  // Keep this fire-and-forget: a hard provider outage should not stall the DEX
  // rotation, and a `this.log`/`bot.log` typo must never throw back into the
  // main loop. Use console.log so a missing logger can never become a runtime
  // error, and route provider errors through the bot event bus so the dashboard
  // and health watch still see them.
  const ingest = (rows) => {
    if (!rows.length) return;
    const { added } = bot.signalBook.ingest(sourceKey, rows);
    if (added) {
      bot.emit({ type: 'signals', source: sourceKey, added, total: bot.signalBook.rows.length });
    }
    // Mirror the open-provider rows into the screener view so the dashboard's
    // "Signals & screener" card shows real CoinGecko rows instead of an empty
    // table that reads as "no key / no data". The screener is the provider's own
    // table; the signal book is the hint table the rotation reads.
    if (typeof bot.ingestScreenerRows === 'function') {
      try { bot.ingestScreenerRows(rows); } catch { /* never break the poll */ }
    }
  };

  const poll = async () => {
    console.log(`[open-signals] ${provider} polled (${everySec}s)`);
    try {
      const rows = await instance.fetchSignals();
      ingest(rows);
    } catch (e) {
      bot.emit({ type: 'signal-error', source: sourceKey, error: String(e.message || e).slice(0, 240) });
    }
  };

  // Initial poll
  poll().catch((e) => bot.emit({ type: 'signal-error', source: sourceKey, error: String(e.message || e).slice(0, 240) }));

  bot._openSignalInterval = setInterval(poll, everySec * 1000);

  console.log(`[open-signals] ${provider} started (every ${everySec}s)`);
}
