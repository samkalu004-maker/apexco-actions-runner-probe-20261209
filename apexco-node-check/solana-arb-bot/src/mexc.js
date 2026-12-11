import crypto from 'node:crypto';
import { assertLiveExecutionEnabled } from './live-execution-lock.js';

/**
 * MEXC spot client — zero dependencies (node:crypto for HMAC signing).
 *
 * This is the second wired venue for the cross-venue (CEX↔CEX) matrix: with
 * MEXC_API_KEY + MEXC_API_SECRET set, a row whose other leg is Binance stops
 * being "keyed but not placeable" and can actually fire.
 *
 * SIGNING (spot v3): every signed call sends its parameters as a query string
 * plus `timestamp` (ms) and `recvWindow`, with
 *   signature = HMAC-SHA256(secret, the exact query string), hex
 * appended last, and the access key in the `X-MEXC-APIKEY` header. Verified
 * against MEXC's own published vector: the query
 *   symbol=BTCUSDT&side=BUY&type=LIMIT&quantity=1&price=11&recvWindow=5000&timestamp=1644489390087
 * with secret 45d0b3c2... yields fd3e4e85... (see the client test).
 *
 * ORDERS: MARKET BUY takes `quoteOrderQty` (spend quote, e.g. USDT), MARKET
 * SELL takes `quantity` (base units). MEXC publishes its granularity as
 * precisions and minimums rather than LOT_SIZE filters, so quantities are
 * rounded DOWN to the symbol's precision and checked against the published
 * minimums before a request is sent — never rounded up into a bigger trade.
 *
 * LIVE MAINNET ONLY. There is no testnet and no dry-run: a signed order is a
 * real order. Leave the keys empty to keep the venue scan-only.
 */

const MAINNET = 'https://api.mexc.com';

export class MexcClient {
  constructor({
    apiKey = '',
    apiSecret = '',
    recvWindow = 5_000,
    timeoutMs = 10_000,
    host = MAINNET,
  } = {}) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.recvWindow = recvWindow;
    this.timeoutMs = timeoutMs;
    this.host = host;
    this.lastError = null;
    this._symbols = new Map();
  }

  get configured() { return Boolean(this.apiKey && this.apiSecret); }

  /** HMAC-SHA256 hex of the exact query string, as MEXC expects it. */
  static sign(secret, query) {
    return crypto.createHmac('sha256', secret).update(query).digest('hex');
  }

  /** Round a value DOWN to `decimals` places (MEXC-safe decimal string). */
  static roundDown(value, decimals) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0';
    const d = Math.min(8, Math.max(0, Number(decimals) || 0));
    const f = Math.pow(10, d);
    return (Math.floor(n * f + 1e-9) / f).toFixed(d);
  }

  async _get(path, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const url = this.host + path + (qs ? '?' + qs : '');
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      this.lastError = 'HTTP ' + res.status + ': ' + JSON.stringify(j).slice(0, 160);
      throw new Error('MEXC ' + path + ' -> ' + this.lastError);
    }
    return j;
  }

  async _signed(method, path, params = {}) {
    if (String(method).toUpperCase() !== 'GET') assertLiveExecutionEnabled(process.env, 'MEXC order placement');
    if (!this.configured) throw new Error('MEXC API keys not configured');
    const p = { ...params, recvWindow: this.recvWindow, timestamp: Date.now() };
    const query = new URLSearchParams(p).toString();
    const signature = MexcClient.sign(this.apiSecret, query);
    const res = await fetch(this.host + path + '?' + query + '&signature=' + signature, {
      method,
      headers: { 'X-MEXC-APIKEY': this.apiKey },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || (j && j.code !== undefined && j.msg)) {
      this.lastError = 'HTTP ' + res.status + ': ' + JSON.stringify(j).slice(0, 160);
      throw new Error('MEXC ' + path + ' -> ' + (j && j.msg ? j.msg + ' (code ' + j.code + ')' : this.lastError));
    }
    return j;
  }

  /**
   * Trading rules for one symbol, cached for the process lifetime.
   * Returns { symbol, base, quote, baseDecimals, quoteDecimals, minQty, minQuote }.
   */
  async symbolInfo(symbol) {
    if (this._symbols.has(symbol)) return this._symbols.get(symbol);
    const j = await this._get('/api/v3/exchangeInfo', { symbol });
    const s = (j.symbols ?? [])[0];
    if (!s) throw new Error('MEXC ' + symbol + ': not listed');
    const pos = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
    const info = {
      symbol: s.symbol ?? symbol,
      base: s.baseAsset ?? null,
      quote: s.quoteAsset ?? null,
      baseDecimals: Math.min(8, Math.max(0, Math.round(pos(s.baseAssetPrecision, 8)))),
      quoteDecimals: Math.min(8, Math.max(0, Math.round(pos(s.quoteAssetPrecision ?? s.quotePrecision, 8)))),
      minQty: pos(s.baseSizePrecision, 0),
      minQuote: pos(s.quoteAmountPrecisionMarket ?? s.quoteAmountPrecision, 0),
    };
    this._symbols.set(symbol, info);
    return info;
  }

  /**
   * READ-ONLY credential probe: the signed account snapshot, sanitized.
   *
   * This is what GET /api/keys/check uses to prove the key pair signs correctly
   * and inspect account/key permissions WITHOUT placing an order — signed GETs
   * to /api/v3/account and /api/v3/apiKeyInfo only. It returns no key material,
   * balances, raw IP values or uid.
   */
  async keyCheck() {
    const acct = await this._signed('GET', '/api/v3/account');
    // MEXC's account flags are account-level capabilities. Query the separate
    // API-key metadata endpoint to inspect the permissions actually attached
    // to this key; never return the key identifier, balances or raw IP values.
    const key = await this._signed('GET', '/api/v3/apiKeyInfo', { accessKey: this.apiKey });
    const apiKeyPermissions = String(key.permissions ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean)
      .slice(0, 30);
    const remainingValidity = Number(key.remainingValidity);
    return {
      canTrade: typeof acct.canTrade === 'boolean' ? acct.canTrade : null,
      accountCanWithdraw: typeof acct.canWithdraw === 'boolean' ? acct.canWithdraw : null,
      canDeposit: typeof acct.canDeposit === 'boolean' ? acct.canDeposit : null,
      accountType: typeof acct.accountType === 'string' ? acct.accountType : null,
      accountPermissions: Array.isArray(acct.permissions) ? acct.permissions.filter((p) => typeof p === 'string').slice(0, 20) : null,
      apiKeyStatus: typeof key.status === 'string' ? key.status : null,
      apiKeyPermissions,
      spotTradingPermissionEnabled: apiKeyPermissions.includes('SPOT_DEAL_WRITE'),
      withdrawalPermissionEnabled: apiKeyPermissions.some((p) => /(?:^|_)WITHDRAW_WRITE$/.test(p)),
      transferPermissionEnabled: apiKeyPermissions.includes('SPOT_TRANSFER_WRITE'),
      ipWhitelistConfigured: Boolean(String(key.ipWhiteList ?? '').trim()),
      apiKeyValidityDays: Number.isFinite(remainingValidity) ? remainingValidity : null,
    };
  }

  /**
   * MARKET order.
   *  - { quoteQty } (BUY)  -> spend that much quote (quoteOrderQty)
   *  - { quantity }        -> buy/sell that much of the base asset
   */
  async marketOrder({ symbol, side, quantity, quoteQty }) {
    const info = await this.symbolInfo(symbol);
    const params = { symbol, side, type: 'MARKET' };

    if (quoteQty !== undefined) {
      if (side !== 'BUY') throw new Error('quoteQty is only valid for BUY orders');
      const q = Number(quoteQty);
      if (!(q > 0)) throw new Error('MEXC ' + symbol + ': quoteQty must be > 0');
      if (info.minQuote > 0 && q < info.minQuote) {
        throw new Error('MEXC ' + symbol + ': ' + q + ' below the minimum order amount ' + info.minQuote);
      }
      const rounded = MexcClient.roundDown(q, info.quoteDecimals);
      if (!(Number(rounded) > 0)) throw new Error('MEXC ' + symbol + ': quoteQty rounds to zero');
      params.quoteOrderQty = rounded;
    } else {
      const rounded = MexcClient.roundDown(quantity, info.baseDecimals);
      if (!(Number(rounded) > 0)) {
        throw new Error('MEXC ' + symbol + ': quantity rounds to zero (have ' + quantity + ' at ' + info.baseDecimals + ' decimals)');
      }
      if (info.minQty > 0 && Number(rounded) < info.minQty) {
        throw new Error('MEXC ' + symbol + ': quantity ' + rounded + ' below the minimum ' + info.minQty);
      }
      params.quantity = rounded;
    }

    const order = await this._signed('POST', '/api/v3/order', params);
    return {
      orderId: order.orderId ?? null,
      symbol: order.symbol ?? symbol,
      side: order.side ?? side,
      executedQty: Number(order.executedQty ?? order.origQty ?? 0),
      executedQuote: Number(order.cummulativeQuoteQty ?? order.cummulativeQuoteQuantity ?? 0),
      status: order.status ?? null,
    };
  }
}
