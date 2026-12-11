import crypto from 'node:crypto';
import { assertLiveExecutionEnabled } from './live-execution-lock.js';

/**
 * Binance spot client — zero dependencies (node:crypto for HMAC signing).
 *
 * Two faces:
 *  - PUBLIC (no keys): book tickers (best bid/ask) used as the CEX reference
 *    price for DEX↔CEX spread scanning. Always available.
 *  - SIGNED (BINANCE_API_KEY + BINANCE_API_SECRET in .env): account balances
 *    and MARKET order placement for auto-execution. Until keys are present
 *    the bot scans and alerts CEX spreads but never trades them.
 *
 * LIVE MAINNET ONLY. There is no testnet routing and no paper/dry-run path:
 * every signed call goes to api.binance.com and every fill is a real fill.
 * Test a change with the scan-only mode (no keys) or not at all.
 *
 * NOTE on inventory: cross-venue loops split funds between the wallet (SOL /
 * tokens) and the Binance spot account (USDT). The bot trades BOTH directions
 * (buy-DEX/sell-CEX and buy-CEX/sell-DEX) which keeps inventories naturally
 * balanced; keep USDT on Binance and SOL in the wallet, roughly half each.
 */

const MAINNET = 'https://api.binance.com';

/**
 * Hosts that serve Binance's GLOBAL spot books over the unsigned public API.
 *
 * api.binance.com answers HTTP 451 to any request from a US egress, which is
 * where this bot's Render deployment runs — so pinning it here meant the
 * DEX↔CEX leg could never quote in production while working perfectly on a
 * developer's machine. `data-api.binance.vision` is Binance's own anonymous
 * market-data host and serves the SAME order books, so quotes stay honest.
 *
 * api.binance.us is deliberately NOT in this list. It is a separate exchange
 * with separate books and separate balances; quoting it here would invent
 * spreads the account could never cross.
 */
export const BINANCE_PUBLIC_HOSTS = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
];

export class BinanceClient {
  constructor({
    apiKey = '', apiSecret = '',
    feeBps = 10,          // taker fee per side (0.1% default; 7.5 with BNB discount)
    recvWindow = 5_000,
    timeoutMs = 10_000,
  } = {}) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.feeBps = feeBps;
    this.recvWindow = recvWindow;
    this.timeoutMs = timeoutMs;
    this.host = MAINNET;
    this.lastError = null;
    this.symbolFilters = new Map(); // symbol -> { stepSize, tickSize, minNotional }
    // CEX trade size: when the operator pins CEX_TRADE_SIZE_USD, the CEX leg
    // (buy base with USDT / sell base for USDT) runs at exactly this many USD
    // per trade, regardless of the shared USD band and of SOL. 0 = fall back to
    // the common sized amount each order receives from the bot. Built from the
    // config only when the binance client is created.
    this.cexTradeSizeUsd = 0;
    // symbol -> when we last confirmed Binance does not list it, as a TIMESTAMP
    // rather than a permanent set. A membership cache here is load-bearing but
    // dangerous: if it is ever populated wrongly it silently disables the whole
    // CEX leg of the strategy for the life of the process (see isUnlisted).
    this._badSymbols = new Map();
    this._badClearedAt = 0;
  }

  get configured() { return Boolean(this.apiKey && this.apiSecret); }

  /** How long a "Binance does not list this" belief survives before re-probing. */
  static get UNLISTED_TTL_MS() { return 15 * 60_000; }

  /**
   * Translate the fatal Binance rejections into an actionable sentence.
   *
   * The raw body explains nothing, and the two that cost real debugging time are
   * both invisible in it: a 451 is the HOST's egress region being blocked — the
   * whole CEX leg dies, public books and signed calls alike, whatever the
   * balances say — and -2014/-2015 is a credential problem, not a market one.
   * Returns null when there is nothing useful to add (the raw body is used).
   */
  static explainError(status, body) {
    const code = Number(body?.code);
    const msg = String(body?.msg ?? '').slice(0, 140);
    const suffix = msg ? ` [${msg}]` : '';
    if (status === 451 || /restricted location/i.test(msg)) {
      return 'Binance refuses requests from this host\u2019s region (HTTP 451) \u2014 nothing to do with the market '
        + 'or the keys. Public BOOK data is read through the anonymous market-data host and keeps working; '
        + 'SIGNED calls (balances, orders) have no such mirror, so trading needs a permitted region '
        + `(southeast-asia, ams) \u2014 see DEPLOY.md.${suffix}`;
    }
    if (code === -2014) {
      return 'Binance rejected the API-key FORMAT (-2014): the value is malformed \u2014 typically a .env value '
        + 'stored WITH its surrounding quotes ("abc\u2026") or with trailing whitespace. Re-paste it without quotes.'
        + suffix;
    }
    if (code === -2015) {
      return 'Binance rejected the API-key/IP/permissions (-2015): the key may be IP-restricted to another address '
        + `or lack Spot trading. Allow this host\u2019s egress IP on the key, or drop the restriction.${suffix}`;
    }
    if (code === -1021 || code === -1022) {
      return `Binance rejected the request timestamp/signature (${code}): the host clock is out of sync with Binance.${suffix}`;
    }
    return null;
  }

  /**
   * UNSIGNED public market data. Walks BINANCE_PUBLIC_HOSTS until one answers,
   * because the mainnet host 451s from US egress while the public-data host
   * serves the same books. A host that worked once is tried first next time
   * (no doubled latency per scan cycle); it is forgotten the moment it starts
   * refusing, so a block appearing later just re-probes the list.
   *
   * Only region/permission refusals fall through to the next host — a 400 is a
   * real rejection (bad symbol, bad parameter) and must surface immediately
   * rather than being retried against another host.
   */
  async _get(path, params = {}) {
    const q = new URLSearchParams(params).toString();
    const prefer = this._publicHost;
    const order = prefer
      ? [prefer, ...BINANCE_PUBLIC_HOSTS.filter((h) => h !== prefer)]
      : BINANCE_PUBLIC_HOSTS;
    let lastErr = null;
    for (const host of order) {
      const anonymous = host.includes('binance.vision');
      let res;
      try {
        res = await fetch(`${host}${path}${q ? `?${q}` : ''}`, {
          headers: this.apiKey && !anonymous ? { 'X-MBX-APIKEY': this.apiKey } : {},
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        lastErr = new Error(`Binance ${path} via ${new URL(host).host} -> ${String(e.message || e).slice(0, 80)}`);
        this._publicHost = null;
        continue;
      }
      const j = await res.json().catch(() => ({}));
      if (res.ok) {
        this._publicHost = host;
        return j;
      }
      this.lastError = `HTTP ${res.status}: ${JSON.stringify(j).slice(0, 160)}`;
      const blocked = res.status === 451 || res.status === 403;
      if (!blocked) {
        throw new Error(`Binance ${path} -> ${BinanceClient.explainError(res.status, j) ?? this.lastError}`);
      }
      lastErr = new Error(`Binance ${path} via ${new URL(host).host} -> ${BinanceClient.explainError(res.status, j) ?? this.lastError}`);
      this._publicHost = null;
    }
    throw lastErr ?? new Error(`Binance ${path} unreachable`);
  }

  async _signed(method, path, params = {}) {
    if (String(method).toUpperCase() !== 'GET') assertLiveExecutionEnabled(process.env, 'Binance order placement');
    if (!this.configured) throw new Error('Binance API keys not configured');
    const p = { ...params, timestamp: Date.now(), recvWindow: this.recvWindow };
    const query = new URLSearchParams(p).toString();
    const sig = crypto.createHmac('sha256', this.apiSecret).update(query).digest('hex');
    const res = await fetch(`${this.host}${path}?${query}&signature=${sig}`, {
      method,
      headers: { 'X-MBX-APIKEY': this.apiKey },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      this.lastError = `HTTP ${res.status}: ${JSON.stringify(j).slice(0, 160)}`;
      throw new Error(`Binance ${path} -> ${BinanceClient.explainError(res.status, j) ?? this.lastError}`);
    }
    return j;
  }

  /** Best bid/ask for one symbol, e.g. bookTicker('SOLUSDT') -> { bid, ask }. */
  async bookTicker(symbol) {
    const j = await this._get('/api/v3/ticker/bookTicker', { symbol });
    // Binance fields are bidPrice/askPrice (bid/ask are never present).
    return { bid: Number(j.bidPrice ?? j.bid), ask: Number(j.askPrice ?? j.ask), bidQty: Number(j.bidQty), askQty: Number(j.askQty) };
  }

  /**
   * Order-book depth for one symbol (public mainnet data):
   *   { bids: [[price, qty], ...], asks: [[price, qty], ...] }
   *
   * Used by the size planner to MEASURE how much a real order of a given
   * notional would walk the book, instead of assuming top-of-book fills — the
   * CEX leg is where a large size stops being free.
   */
  /**
   * Order-book depth for one symbol (public mainnet data):
   *   { bids: [[price, qty], ...], asks: [[price, qty], ...] }
   *
   * The size planner uses it to MEASURE how far a real order of a given
   * notional walks the book, instead of assuming a top-of-book fill — the CEX
   * leg is where a big size stops being free.
   */
  async depth(symbol, limit = 100) {
    const j = await this._get('/api/v3/depth', { symbol, limit });
    return {
      bids: (j.bids ?? []).map(([p, q]) => [Number(p), Number(q)]),
      asks: (j.asks ?? []).map(([p, q]) => [Number(p), Number(q)]),
    };
  }

  /** Book tickers for many symbols in one call: { SOLUSDT: {...}, ... }.
   *  Binance rejects the WHOLE batch if any symbol is invalid (-1121), so on
   *  batch failure the offending symbol(s) are found by bisection and cached as
   *  bad — one unlisted meme coin must not kill the CEX reference scan every
   *  cycle, and finding it must not cost n sequential requests either. */
  async bookTickers(symbols) {
    if (!symbols.length) return {};
    const attempt = symbols.filter((s) => !this.isUnlisted(s));
    if (!attempt.length) {
      // Every symbol we were asked about is marked unlisted. That is either real
      // (a batch of genuinely dead pairs) or the fingerprint of a poisoned
      // cache — and the difference decides whether ANY CEX row can exist. Do not
      // trust it silently: re-probe with a clean slate, rate-limited so a batch
      // of genuinely dead symbols cannot burn quota every cycle.
      if (this._badSymbols.size && Date.now() - this._badClearedAt > 60_000) {
        this._badClearedAt = Date.now();
        this._badSymbols.clear();
        return this.bookTickers(symbols);
      }
      return {};
    }
    try {
      const j = await this._get('/api/v3/ticker/bookTicker', { symbols: JSON.stringify(attempt) });
      const out = {};
      for (const t of Array.isArray(j) ? j : [j]) {
        if (t?.symbol) out[t.symbol] = { bid: Number(t.bidPrice ?? t.bid), ask: Number(t.askPrice ?? t.ask), bidQty: Number(t.bidQty), askQty: Number(t.askQty) };
      }
      return out;
    } catch (e) {
      // The batch was rejected. Its usual cause is a symbol Binance does not
      // list (-1121 "Invalid symbol"), and the exchange rejects the WHOLE batch
      // for it — which is why enabling one unlisted pair used to wipe out every
      // CEX row until it was disabled again.
      //
      // One unfiltered call returns EVERY listed symbol, so we can answer both
      // questions at once: which of our symbols are unlisted and what the
      // tickers are for the rest (no per-symbol probing, one request).
      //
      // Only an AUTHORITATIVE list may mark anything unlisted. A rate limit, a
      // maintenance window or a non-JSON body all arrive here too, and an empty
      // or junk list must never be read as "Binance lists nothing" — that is how
      // every symbol once got cached as unlisted, freezing the CEX board behind
      // a "not listed on Binance (cached)" skip until the process restarted.
      const all = await this._allTickers().catch(() => null);
      if (!BinanceClient._isAuthoritative(all)) throw e;
      const out = {};
      for (const s of attempt) {
        const t = all[s];
        if (t) out[s] = t;
        else this._badSymbols.set(s, Date.now());
      }
      if (!Object.keys(out).length) throw e; // nothing usable: report the failure
      return out;
    }
  }

  /**
   * A ticker map is only trustworthy if it contains symbols Binance has always
   * listed. Anything else (empty, an error object, a partial page) tells us
   * nothing about which of OUR symbols exist, so it must not be used to mark
   * any of them unlisted.
   */
  static _isAuthoritative(all) {
    return !!all && Object.keys(all).length > 100 && !!all.BTCUSDT && !!all.ETHUSDT;
  }

  /**
   * True while this symbol is believed to be absent from Binance. The belief
   * EXPIRES: listings do change, and a cache that can never be re-probed turns a
   * single bad response into a permanent, invisible outage of the CEX leg.
   */
  isUnlisted(symbol) {
    const at = this._badSymbols.get(symbol);
    if (at === undefined) return false;
    if (Date.now() - at > BinanceClient.UNLISTED_TTL_MS) {
      this._badSymbols.delete(symbol);
      return false;
    }
    return true;
  }

  /** Symbols currently believed unlisted (expired beliefs dropped). */
  get unlistedSymbols() {
    return [...this._badSymbols.keys()].filter((s) => this.isUnlisted(s));
  }

  /** Every listed symbol's best bid/ask in ONE call (no symbol filter). */
  async _allTickers() {
    const j = await this._get('/api/v3/ticker/bookTicker', {});
    const out = {};
    for (const t of Array.isArray(j) ? j : [j]) {
      if (t?.symbol) out[t.symbol] = { bid: Number(t.bidPrice ?? t.bid), ask: Number(t.askPrice ?? t.ask), bidQty: Number(t.bidQty), askQty: Number(t.askQty) };
    }
    return out;
  }

  /** Exchange filters (LOT_SIZE stepSize / NOTIONAL min) — cached per symbol. */
  async _filters(symbol) {
    if (this.symbolFilters.has(symbol)) return this.symbolFilters.get(symbol);
    const j = await this._get('/api/v3/exchangeInfo', { symbol });
    const sym = j.symbols?.[0];
    const f = { stepSize: 0, tickSize: 0, minNotional: 0 };
    for (const filter of sym?.filters ?? []) {
      if (filter.filterType === 'LOT_SIZE') f.stepSize = Number(filter.stepSize);
      if (filter.filterType === 'PRICE_FILTER') f.tickSize = Number(filter.tickSize);
      if (filter.filterType === 'NOTIONAL' || filter.filterType === 'MIN_NOTIONAL') {
        f.minNotional = Number(filter.minNotional ?? filter.notional ?? 0);
      }
    }
    this.symbolFilters.set(symbol, f);
    return f;
  }

  /** Round a quantity DOWN to the symbol's LOT_SIZE step (string, Binance-safe). */
  static roundToStep(qty, step) {
    if (!(step > 0)) return String(qty);
    const decimals = Math.max(0, Math.round(-Math.log10(step)));
    const stepped = Math.floor(qty / step) * step;
    return stepped.toFixed(Math.min(decimals, 8));
  }

  /** Free balance of an asset from the SIGNED (live) account. */
  async balance(asset) {
    const acct = await this._signed('GET', '/api/v3/account');
    const b = (acct.balances ?? []).find((x) => x.asset === asset);
    return b ? Number(b.free) : 0;
  }

  /** Signed account snapshot (cached ~10s) — validates keys + permissions. */
  async account() {
    if (this._acctAt && Date.now() - this._acctAt < 10_000) return this._acct;
    const acct = await this._signed('GET', '/api/v3/account');
    this._acct = acct;
    this._acctAt = Date.now();
    return acct;
  }

  /**
   * READ-ONLY credential probe: the signed account snapshot, sanitized.
   *
   * This is what GET /api/keys/check uses to prove the key pair signs correctly
   * and to show what the account may do, WITHOUT placing an order — a signed
   * GET /api/v3/account only. No key material, no account ids.
   */
  async keyCheck() {
    const acct = await this._signed('GET', '/api/v3/account');
    const balances = (acct.balances ?? [])
      .map((b) => ({ asset: b.asset, free: Number(b.free ?? 0), locked: Number(b.locked ?? 0) }))
      .filter((b) => Number.isFinite(b.free) && Number.isFinite(b.locked) && b.free + b.locked > 0)
      .sort((a, b) => (b.free + b.locked) - (a.free + a.locked))
      .slice(0, 10);
    return {
      canTrade: acct.canTrade ?? null,
      canWithdraw: acct.canWithdraw ?? null,
      canDeposit: acct.canDeposit ?? null,
      accountType: acct.accountType ?? null,
      permissions: Array.isArray(acct.permissions) ? acct.permissions : null,
      balances,
    };
  }

  /** Free balance of an asset from the SIGNED account (throws on bad keys). */
  async liveFree(asset) {
    const acct = await this.account();
    const b = (acct.balances ?? []).find((x) => x.asset === asset);
    return b ? Number(b.free) : 0;
  }

  /**
   * MARKET order.
   *  - { quantity }         -> buy/sell that much of the base asset
   *  - { quoteQty } (buy)   -> spend that much USDT (quoteOrderQty)
   *  - { cexTradeSizeUsd }  -> cap the USD notional the CEX leg is allowed to
   *                            run at. Set by the bot (`cexFloorUsd` in
   *                            config.js) to a hard $N per trade ($5 today), so
   *                            a $5 order never becomes $5.75 when SOL drifts.
   *                            0 = use the caller's quoteQty as-is.
   *  Respects LOT_SIZE/MIN_NOTIONAL filters, then the CEX floor.
   */
  async marketOrder({ symbol, side, quantity, quoteQty }) {
    const f = await this._filters(symbol);
    const params = { symbol, side, type: 'MARKET' };
    if (quoteQty !== undefined) {
      if (side !== 'BUY') throw new Error('quoteQty is only valid for BUY orders');
      // Floor of the order: Binance refuses anything under its own minNotional,
      // and a bot pinned to a fixed $5 CEX size still has to clear that native
      // granularity (a $10 minNotional on a thin book would round the order up
      // into a bigger trade, which is what the operator is trying to avoid).
      const floor = f.minNotional > 0 ? f.minNotional : 0;
      if (floor && quoteQty < floor) throw new Error(`Binance ${symbol}: $${quoteQty} below min notional ${floor}`);
      // CEX floor: the bot caps the USD notional at exactly `this.cexTradeSizeUsd`
      // (the pinned $5 double-checked below), so even if the caller hands us
      // more, the order can never exceed it. The `Math.max` below is so the cap
      // silently pull a caller's quoteQty back down below what a plain BINANCE
      // order would have used — only a bot that requests CEX_TRADE_SIZE_USD
      // ever hits this branch.
      if (this.cexTradeSizeUsd > 0) {
        if (quoteQty > this.cexTradeSizeUsd) {
          quoteQty = this.cexTradeSizeUsd;
        }
        if (quoteQty < this.cexTradeSizeUsd) {
          // A pin below the floor rounds UP through the symbol's native
          // granularity, which is the only way a small order can reach the
          // minimum of a thin book under a hard $5 cap. Message tells the
          // operator exactly what happened so they can raise CEX_TRADE_SIZE_USD
          // or fund the pair at the split.
          throw new Error(`Binance ${symbol}: $${quoteQty} below the pinned CEX floor $${this.cexTradeSizeUsd} — the order rounded UP through the book's native granularity (minNotional $${floor}). Raise CEX_TRADE_SIZE_USD or resolve the split.`);
        }
      }
      params.quoteOrderQty = String(quoteQty);
    } else {
      const qty = BinanceClient.roundToStep(quantity, f.stepSize);
      if (Number(qty) <= 0) throw new Error(`Binance ${symbol}: quantity rounds to zero (have ${quantity}, step ${f.stepSize})`);
      params.quantity = qty;
    }
    const order = await this._signed('POST', '/api/v3/order', params);
    // executedQty/cummulativeQuoteQty give the true average fill price.
    return {
      orderId: order.orderId,
      symbol: order.symbol,
      side: order.side,
      executedQty: Number(order.executedQty ?? 0),
      executedQuote: Number(order.cummulativeQuoteQty ?? 0),
      status: order.status,
    };
  }
}
