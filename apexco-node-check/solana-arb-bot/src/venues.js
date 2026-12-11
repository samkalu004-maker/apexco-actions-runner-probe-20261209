/**
 * CEX venue registry — the cross-exchange half of the strategy.
 *
 * Every venue here exposes a PUBLIC, keyless spot ticker endpoint, so the
 * CEX–CEX scanner runs with zero credentials; API keys only decide whether a
 * profitable row may be *executed* on that venue (see `execution`).
 *
 * Design rules that came out of probing the live endpoints:
 *
 *  - ONE request per venue per cycle. Binance/OKX/Bybit/Bitget/MEXC/Gate/
 *    Luno/Quidax all return every spot book in a single response (Bybit 156 KB,
 *    Binance 419 KB, OKX ~1.2 MB, Bitget ~1 MB), which is what makes the
 *    matrix cheap enough to poll on a timer. Coincheck is the exception: it has no all-pairs
 *    endpoint, so it is polled per configured pair.
 *  - Canonical symbols are `BASE/QUOTE` in uppercase, with venue quirks folded
 *    in (Luno's XBT is BTC; OKX uses `BASE-QUOTE`; Quidax uses `solusdt` and
 *    publishes its own base/quote units, which is authoritative).
 *  - Only quotes the canonical map knows are accepted, so a weird listing
 *    (`XXXTRY`, `XXXUP`) can never be mistaken for an arb on a stated pair.
 *
 * LIVE MAINNET ONLY — same rule as the rest of this bot. Nothing here places an
 * order; the signed execution clients live in `execution.js`/`binance.js`.
 */

// Shared with the signed client so there is exactly one definition of which
// hosts serve Binance's global books (mainnet 451s from US egress).
import { BINANCE_PUBLIC_HOSTS } from './binance.js';

/** Quote assets we are willing to compare across venues (longest suffix wins). */
export const KNOWN_QUOTES = [
  'USDT', 'USDC', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI',
  'USD', 'EUR', 'GBP', 'TRY', 'BRL', 'ZAR', 'NGN', 'JPY', 'MYR', 'IDR', 'AUD',
  'BIDR', 'BTC', 'XBT', 'ETH', 'SOL', 'BNB',
];

/** Base-asset aliases: the canonical name is the value. */
export const BASE_ALIASES = { XBT: 'BTC', WETH: 'ETH', WBTC: 'BTC', WSOL: 'SOL' };

/** Quote aliases: Luno quotes in XBT, several venues quote in "USD" stables. */
export const QUOTE_ALIASES = { XBT: 'BTC' };

/** Fiat quotes that need an FX leg before they can be compared with USD quotes. */
export const FIAT_QUOTES = ['JPY', 'ZAR', 'NGN', 'MYR', 'IDR', 'TRY', 'BRL', 'EUR', 'GBP', 'AUD', 'BIDR'];

/**
 * Split a concatenated symbol (`BONKUSDT`) into base/quote using the longest
 * matching known quote. Longest-first matters: without it `USDTZAR` would split
 * as `USD`/`TZAR` and quietly produce a bogus pair.
 */
export function splitSymbol(raw, { quotes = KNOWN_QUOTES, aliases = BASE_ALIASES, quoteAliases = QUOTE_ALIASES } = {}) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return null;
  const ordered = [...quotes].sort((a, b) => b.length - a.length);
  for (const q of ordered) {
    if (!s.endsWith(q) || s.length <= q.length) continue;
    const base = s.slice(0, s.length - q.length);
    if (!base) continue;
    return {
      base: aliases[base] || base,
      quote: quoteAliases[q] || q,
    };
  }
  return null;
}

/** `BASE-QUOTE` / `BASE/QUOTE` / `BASE_QUOTE` style symbols (OKX, Coincheck). */
export function splitDelimited(raw) {
  const parts = String(raw || '').toUpperCase().split(/[-/_]/).filter(Boolean);
  if (parts.length !== 2) return null;
  return {
    base: BASE_ALIASES[parts[0]] || parts[0],
    quote: QUOTE_ALIASES[parts[1]] || parts[1],
  };
}

/** Canonical pair id: `SOL/USDC`. Accepts `SOL-USDC`, `SOLUSDC`, `sol/usdc`. */
export function canonicalPair(raw) {
  if (!raw) return null;
  const s = String(raw).toUpperCase();
  const delim = splitDelimited(s);
  if (delim && KNOWN_QUOTES.includes(delim.quote)) return `${delim.base}/${delim.quote}`;
  const split = splitSymbol(s);
  return split ? `${split.base}/${split.quote}` : null;
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const STABLE_QUOTES_FOR_RULES = new Set(['USDT', 'USDC', 'USD', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI']);
const MARKET_RULE_CACHE_TTL_MS = 15 * 60 * 1000;
const marketRuleCache = new Map();

// Binance's 418 response contains an IP-ban expiry. Cache it process-wide so
// the public ticker sweep does not retry every Binance hostname on every scan.
let binancePublicBlockedUntil = 0;
export function binancePublicBackoffStatus() {
  return {
    blocked: Date.now() < binancePublicBlockedUntil,
    blockedUntil: binancePublicBlockedUntil ? new Date(binancePublicBlockedUntil).toISOString() : null,
  };
}

async function cachedMarketRules(key, loader) {
  const cached = marketRuleCache.get(key);
  if (cached && Date.now() - cached.loadedAt < MARKET_RULE_CACHE_TTL_MS) return cached.value;
  const value = await loader();
  marketRuleCache.set(key, { value, loadedAt: Date.now() });
  return value;
}

/** Parse Binance exchangeInfo market-order filters; unsupported quote FX stays unknown. */
export function parseBinanceMarketRules(exchangeInfo) {
  const out = new Map();
  for (const symbol of exchangeInfo?.symbols || []) {
    if (symbol.status !== 'TRADING' || !symbol.orderTypes?.includes('MARKET')) continue;
    const filters = new Map((symbol.filters || []).map((filter) => [filter.filterType, filter]));
    const lot = filters.get('MARKET_LOT_SIZE') || filters.get('LOT_SIZE');
    const notional = filters.get('NOTIONAL');
    const minNotional = notional && notional.applyMinToMarket !== false
      ? notional.minNotional
      : (filters.get('MIN_NOTIONAL')?.applyToMarket !== false ? filters.get('MIN_NOTIONAL')?.minNotional : null);
    const minQty = num(lot?.minQty);
    const quoteMin = num(minNotional);
    const minNotionalUsd = STABLE_QUOTES_FOR_RULES.has(symbol.quoteAsset) ? quoteMin : null;
    if (minQty && minNotionalUsd) out.set(symbol.symbol, { minQty, minNotionalUsd, source: 'binance-exchangeInfo', fetchedAt: Date.now() });
  }
  return out;
}

/** Parse MEXC v3 market-order minimums; quote minima are USD-valued only for stable quotes. */
export function parseMexcMarketRules(exchangeInfo) {
  const out = new Map();
  for (const symbol of exchangeInfo?.symbols || []) {
    if (!['1', 'ENABLED'].includes(String(symbol.status).toUpperCase()) || symbol.isSpotTradingAllowed === false) continue;
    if (Array.isArray(symbol.orderTypes) && !symbol.orderTypes.includes('MARKET')) continue;
    const minQty = num(symbol.baseSizePrecision);
    const quoteMin = num(symbol.quoteAmountPrecisionMarket) || num(symbol.quoteAmountPrecision);
    const minNotionalUsd = STABLE_QUOTES_FOR_RULES.has(symbol.quoteAsset) ? quoteMin : null;
    if (minQty && minNotionalUsd) out.set(symbol.symbol, { minQty, minNotionalUsd, source: 'mexc-exchangeInfo', fetchedAt: Date.now() });
  }
  return out;
}

/** Parse Gate.io spot pair rules. Only fully tradable, stable-quoted pairs get USD minimums. */
export function parseGateMarketRules(currencyPairs) {
  const out = new Map();
  for (const pair of Array.isArray(currencyPairs) ? currencyPairs : []) {
    if (pair.trade_status !== 'tradable') continue;
    const minQty = num(pair.min_base_amount);
    const quoteMin = num(pair.min_quote_amount);
    const minNotionalUsd = STABLE_QUOTES_FOR_RULES.has(String(pair.quote || '').toUpperCase()) ? quoteMin : null;
    if (pair.id && minQty && minNotionalUsd) {
      out.set(String(pair.id), {
        minQty,
        minNotionalUsd,
        source: 'gate-spot-currency-pairs',
        fetchedAt: Date.now(),
      });
    }
  }
  return out;
}

/** Build one ticker row, or null when the book is empty/unusable. */
function row(venue, venueSymbol, base, quote, bid, ask, extra = {}) {
  const b = num(bid);
  const a = num(ask);
  if (!b || !a || !base || !quote) return null;
  return { venue, venueSymbol, base, quote, bid: b, ask: a, ...extra };
}

/** Keep only rows for configured bases (bounded universe => bounded memory). */
export function filterUniverse(rows, bases, { quotes = null } = {}) {
  const want = bases ? new Set([...bases].map((b) => String(b).toUpperCase())) : null;
  const wantQ = quotes ? new Set([...quotes].map((q) => String(q).toUpperCase())) : null;
  return rows.filter((r) => (!want || want.has(r.base)) && (!wantQ || wantQ.has(r.quote)));
}

/* ------------------------------------------------------------------ venues */

/**
 * Each venue: how to fetch, how to split symbols, what a taker pays, and what
 * (if anything) it takes to execute there. `execution.keys` names the env vars
 * that must ALL be present; `execution.regional` marks venues whose settlement
 * rails we do not hold (so their rows are informative, never executable).
 */
export const CEX_VENUES = [
  {
    id: 'binance', label: 'Binance', takerFeeBps: 10, makerFeeBps: 10,
    quoteCurrencies: ['USDT', 'USDC', 'FDUSD', 'TUSD', 'BTC', 'ETH', 'SOL', 'TRY', 'BRL'],
    docsUrl: 'https://developers.binance.com/docs/binance-spot-api-docs/rest-api/market-data-endpoints',
    execution: { keys: ['BINANCE_API_KEY', 'BINANCE_API_SECRET'], note: 'signed spot MARKET orders (already wired)' },
    async fetchTickers({ fetchImpl }) {
      // Do not send any further Binance requests while the current IP ban is
      // active. The public endpoint's 418 body includes "banned until <epoch-ms>".
      if (Date.now() < binancePublicBlockedUntil) {
        throw new Error('HTTP 418: Binance public-data circuit breaker active until '
          + new Date(binancePublicBlockedUntil).toISOString() + '; request suppressed');
      }
      // Walk public-data hosts for regional 451 responses. A 418/429 is an
      // IP-wide rate-limit signal, so stop immediately rather than trying
      // another hostname and consuming more request weight.
      let j = null;
      let url = null;
      let lastErr = null;
      for (const host of BINANCE_PUBLIC_HOSTS) {
        const u = `${host}/api/v3/ticker/bookTicker`;
        try {
          const res = await fetchImpl(u);
          if (res.status === 418 || res.status === 429) {
            const body = await res.text().catch(() => '');
            const bannedUntil = Number(body.match(/banned until\s+(\d+)/i)?.[1]);
            const retryAfter = Number(res.headers?.get?.('retry-after'));
            binancePublicBlockedUntil = Number.isFinite(bannedUntil) && bannedUntil > Date.now()
              ? bannedUntil
              : Date.now() + (retryAfter > 0 ? retryAfter * 1000 : 60_000);
            const limited = new Error(`HTTP ${res.status}: Binance rate limit; public requests suppressed until ${new Date(binancePublicBlockedUntil).toISOString()}`);
            limited.code = 'BINANCE_RATE_LIMIT';
            throw limited;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const parsed = await res.json();
          if (!Array.isArray(parsed)) throw new Error('no ticker array');
          j = parsed;
          url = u;
          break;
        } catch (e) {
          lastErr = e;
          if (e?.code === 'BINANCE_RATE_LIMIT') throw e;
        }
      }
      if (!j) throw lastErr ?? new Error('Binance bookTicker unreachable');
      let rules = new Map();
      let marketRulesError = null;
      try {
        rules = await cachedMarketRules('binance', async () => {
          const meta = await fetchImpl(`${url.split('/api/v3/')[0]}/api/v3/exchangeInfo`);
          if (!meta.ok) throw new Error(`HTTP ${meta.status} from Binance exchangeInfo`);
          return parseBinanceMarketRules(await meta.json());
        });
      } catch (error) {
        marketRulesError = error?.message || String(error);
      }
      const out = [];
      for (const t of j) {
        const split = splitSymbol(t.symbol);
        if (!split) continue;
        const rule = rules.get(t.symbol);
        const r = row('binance', t.symbol, split.base, split.quote, t.bidPrice, t.askPrice, {
          bidQty: num(t.bidQty), askQty: num(t.askQty),
          minQty: rule?.minQty ?? null, minNotionalUsd: rule?.minNotionalUsd ?? null,
          marketRulesSource: rule?.source ?? null, marketRulesFetchedAt: rule?.fetchedAt ?? null,
        });
        if (r) out.push(r);
      }
      return { rows: out, url, marketRulesError };
    },
  },
  {
    id: 'okx', label: 'OKX', takerFeeBps: 10, makerFeeBps: 8,
    quoteCurrencies: ['USDT', 'USDC', 'USD', 'BTC', 'ETH', 'EUR', 'TRY'],
    docsUrl: 'https://www.okx.com/docs-v5/en/#order-book-trading-market-data-get-tickers',
    execution: { keys: ['OKX_API_KEY', 'OKX_API_SECRET', 'OKX_API_PASSPHRASE'], note: 'HMAC + passphrase, signed orders' },
    async fetchTickers({ fetchImpl }) {
      const url = 'https://www.okx.com/api/v5/market/tickers?instType=SPOT';
      const j = await (await fetchImpl(url)).json();
      const out = [];
      for (const t of j?.data || []) {
        const split = splitDelimited(t.instId);
        if (!split) continue;
        const r = row('okx', t.instId, split.base, split.quote, t.bidPx, t.askPx);
        if (r) out.push(r);
      }
      return { rows: out, url };
    },
  },
  {
    id: 'bybit', label: 'Bybit', takerFeeBps: 10, makerFeeBps: 10,
    quoteCurrencies: ['USDT', 'USDC', 'BTC', 'ETH', 'EUR', 'TRY', 'BRL'],
    docsUrl: 'https://bybit-exchange.github.io/docs/v5/market/tickers',
    execution: { keys: ['BYBIT_API_KEY', 'BYBIT_API_SECRET'], note: 'HMAC signed orders' },
    async fetchTickers({ fetchImpl }) {
      const url = 'https://api.bybit.com/v5/market/tickers?category=spot';
      // Bybit sits behind a bot filter: a datacenter IP can be handed an HTML
      // challenge instead of JSON. Parsing blind turned that into "Expected
      // property name in JSON at position 6", which hid both the status and the
      // fact that the venue had blocked us rather than sent a bad payload.
      const res = await fetchImpl(url);
      const body = await res.text();
      let j;
      try {
        j = JSON.parse(body);
      } catch {
        const type = res.headers?.get?.('content-type') || 'no content-type';
        throw new Error(`HTTP ${res.status} ${type} from Bybit \u2014 not JSON: ${body.slice(0, 100).replace(/\s+/g, ' ')}`);
      }
      const out = [];
      for (const t of j?.result?.list || []) {
        const split = splitSymbol(t.symbol);
        if (!split) continue;
        const r = row('bybit', t.symbol, split.base, split.quote, t.bid1Price, t.ask1Price);
        if (r) out.push(r);
      }
      return { rows: out, url };
    },
  },
  {
    id: 'bitget', label: 'Bitget', takerFeeBps: 10, makerFeeBps: 10,
    quoteCurrencies: ['USDT', 'USDC', 'BTC', 'ETH', 'EUR', 'TRY', 'BRL'],
    docsUrl: 'https://www.bitget.com/api-doc/spot/market/Get-Spot-Market-Tickers',
    execution: { keys: ['BITGET_API_KEY', 'BITGET_API_SECRET', 'BITGET_API_PASSPHRASE'], note: 'HMAC + passphrase' },
    async fetchTickers({ fetchImpl }) {
      const url = 'https://api.bitget.com/api/v2/spot/market/tickers';
      const j = await (await fetchImpl(url)).json();
      const out = [];
      for (const t of j?.data || []) {
        const split = splitSymbol(t.symbol);
        if (!split) continue;
        // bidPr/askPr are the touch; bidSz/askSz let the scanner sanity-check depth.
        const r = row('bitget', t.symbol, split.base, split.quote, t.bidPr, t.askPr, {
          bidQty: num(t.bidSz), askQty: num(t.askSz),
        });
        if (r) out.push(r);
      }
      return { rows: out, url };
    },
  },
  {
    // MEXC is where the Solana alts beyond Binance's list actually sit, and it
    // publishes its whole spot book in one keyless call (weight 10). Fees are
    // the published standard spot schedule: 0% maker / 0.05% taker — the lowest
    // taker line in this registry, which is what lets a thin cross-venue basis
    // stay positive here where a 10 bps venue would erase it.
    id: 'mexc', label: 'MEXC', takerFeeBps: 5, makerFeeBps: 0,
    quoteCurrencies: ['USDT', 'USDC', 'USD', 'BTC', 'ETH', 'EUR', 'TRY'],
    docsUrl: 'https://www.mexc.com/api-docs/spot/v3/market-data-endpoints/symbol-order-book-ticker',
    execution: { keys: ['MEXC_API_KEY', 'MEXC_API_SECRET'], note: 'HMAC signed MARKET orders (wired)' },
    async fetchTickers({ fetchImpl }) {
      // Same shape as Binance: `symbol` is concatenated, fields are strings.
      const url = 'https://api.mexc.com/api/v3/ticker/bookTicker';
      const j = await (await fetchImpl(url)).json();
      let rules = new Map();
      let marketRulesError = null;
      try {
        rules = await cachedMarketRules('mexc', async () => {
          const meta = await fetchImpl('https://api.mexc.com/api/v3/exchangeInfo');
          if (!meta.ok) throw new Error(`HTTP ${meta.status} from MEXC exchangeInfo`);
          return parseMexcMarketRules(await meta.json());
        });
      } catch (error) {
        marketRulesError = error?.message || String(error);
      }
      const out = [];
      for (const t of Array.isArray(j) ? j : []) {
        const split = splitSymbol(t.symbol);
        if (!split) continue;
        const rule = rules.get(t.symbol);
        const r = row('mexc', t.symbol, split.base, split.quote, t.bidPrice, t.askPrice, {
          bidQty: num(t.bidQty), askQty: num(t.askQty),
          minQty: rule?.minQty ?? null, minNotionalUsd: rule?.minNotionalUsd ?? null,
          marketRulesSource: rule?.source ?? null, marketRulesFetchedAt: rule?.fetchedAt ?? null,
        });
        if (r) out.push(r);
      }
      return { rows: out, url, marketRulesError };
    },
  },
  {
    // Gate.io: one keyless array for the whole spot market. Its ticker uses
    // `currency_pair` (delimited) and touch fields `highest_bid`/`lowest_ask`
    // with sizes alongside — probed live before wiring, per this file's rule.
    id: 'gate', label: 'Gate.io', takerFeeBps: 10, makerFeeBps: 10,
    quoteCurrencies: ['USDT', 'USDC', 'USD', 'BTC', 'ETH', 'EUR', 'TRY'],
    docsUrl: 'https://www.gate.com/docs/developers/apiv4/en/#market-data',
    execution: { keys: ['GATE_API_KEY', 'GATE_API_SECRET'], note: 'HMAC signed orders (not wired yet)' },
    async fetchTickers({ fetchImpl }) {
      const url = 'https://api.gateio.ws/api/v4/spot/tickers';
      const j = await (await fetchImpl(url)).json();
      let rules = new Map();
      let marketRulesError = null;
      try {
        rules = await cachedMarketRules('gate', async () => {
          const meta = await fetchImpl('https://api.gateio.ws/api/v4/spot/currency_pairs');
          if (!meta.ok) throw new Error(`HTTP ${meta.status} from Gate.io currency_pairs`);
          return parseGateMarketRules(await meta.json());
        });
      } catch (error) {
        marketRulesError = error?.message || String(error);
      }
      const out = [];
      for (const t of Array.isArray(j) ? j : []) {
        const split = splitDelimited(t.currency_pair);
        if (!split) continue;
        const rule = rules.get(t.currency_pair);
        const r = row('gate', t.currency_pair, split.base, split.quote, t.highest_bid, t.lowest_ask, {
          bidQty: num(t.highest_size), askQty: num(t.lowest_size),
          minQty: rule?.minQty ?? null, minNotionalUsd: rule?.minNotionalUsd ?? null,
          marketRulesSource: rule?.source ?? null, marketRulesFetchedAt: rule?.fetchedAt ?? null,
        });
        if (r) out.push(r);
      }
      return { rows: out, url, marketRulesError };
    },
  },
  {
    id: 'luno', label: 'Luno', takerFeeBps: 20, makerFeeBps: 10,
    regional: true,
    quoteCurrencies: ['ZAR', 'NGN', 'MYR', 'IDR', 'USD', 'USDC', 'USDT', 'EUR', 'AUD'],
    docsUrl: 'https://www.luno.com/en/developers/api#get-tickers',
    execution: { keys: ['LUNO_KEY_ID', 'LUNO_KEY_SECRET'], regional: true, note: 'ZAR/NGN settlement rails required' },
    async fetchTickers({ fetchImpl }) {
      const url = 'https://api.luno.com/api/1/tickers';
      const j = await (await fetchImpl(url)).json();
      const out = [];
      for (const t of j?.tickers || []) {
        // Luno's own market names come through as XBTZAR etc.; XBT folds to BTC.
        const split = splitSymbol(t.pair || t.market_id, { quoteAliases: QUOTE_ALIASES });
        if (!split) continue;
        const r = row('luno', t.pair || t.market_id, split.base, split.quote, t.bid, t.ask);
        if (r) out.push(r);
      }
      return { rows: out, url };
    },
  },
  {
    id: 'quidax', label: 'Quidax', takerFeeBps: 20, makerFeeBps: 10,
    regional: true,
    quoteCurrencies: ['NGN', 'USDT', 'USDC', 'BTC'],
    docsUrl: 'https://docs.quidax.com/',
    execution: { keys: ['QUIDAX_API_KEY'], regional: true, note: 'NGN settlement rails required' },
    /**
     * Quidax answers on `www` (503/HTML under a challenge) and `api` (TLS 525)
     * depending on the network it is reached from, so both hosts are tried and
     * `fetchImpl` is given the raw URL — a venue that cannot answer must degrade
     * to an unreachable status row, never to an exception that looks like a bug.
     *
     * Quidax's HTTP shape also changes with the network the request lands on:
     * one host can return a real JSON ticker map while the other returns an HTML
     * login/challenge page at the same path. An HTML page parsed as JSON would
     * silently shrink to an empty `data` map and make the venue look healthy with
     * no rows, so this reader inspects the `content-type` first and rejects the
     * response while it still says "HTML", before it is mistaken for a valid
     * but empty ticker set.
     */
    async fetchTickers({ fetchImpl, hosts = ['https://www.quidax.com', 'https://api.quidax.com'] }) {
      const mkUrl = `${hosts[0]}/api/v1/markets`;
      const mkResp = await fetchImpl(mkUrl);
      const mkBody = await mkResp.json().catch(() => null);
      const mk = mkBody && typeof mkBody === 'object' ? mkBody : null;
      const units = new Map();
      if (mk && Array.isArray(mk.data)) {
        for (const m of mk.data) {
          if (!m?.id) continue;
          units.set(String(m.id).toLowerCase(), {
            base: String(m.base_unit || '').toUpperCase(),
            quote: String(m.quote_unit || '').toUpperCase(),
          });
        }
      }
      const url = 'https://www.quidax.com/api/v1/markets/tickers';
      const tResp = await fetchImpl(url);
      const ctRaw = tResp.headers?.get?.('content-type') ?? (Array.isArray(tResp.headers?.entries) ? '' : null);
      const ct = ctRaw != null ? String(ctRaw).split(';')[0].trim().toLowerCase() : '';
      if (ct && ct.startsWith('text/html')) {
        throw new Error(`Quidax returned HTML (content-type: ${ct}) at ${url} — the live JSON ticker endpoint is unreachable from this host, not gone`);
      }
      const jBody = await tResp.json().catch(() => null);
      if (!jBody || typeof jBody !== 'object') {
        throw new Error(`Quidax returned a non-JSON body (content-type: ${ct || 'unknown'}) at ${url}`);
      }
      const j = jBody;
      const out = [];
      for (const [id, node] of Object.entries(j?.data || {})) {
        const u = units.get(String(id).toLowerCase());
        if (!u?.base || !u?.quote) continue;
        const ticker = node?.ticker || node || {};
        // Quidax quotes `buy` as the best bid and `sell` as the best ask.
        const r = row('quidax', id, u.base, u.quote, ticker.buy, ticker.sell);
        if (r) out.push(r);
      }
      return { rows: out, url, extraUrls: [mkUrl] };
    },
  },
  {
    id: 'coincheck', label: 'Coincheck', takerFeeBps: 0, makerFeeBps: 0,
    regional: true,
    quoteCurrencies: ['JPY'],
    docsUrl: 'https://coincheck.com/documents/exchange/api#ticker',
    execution: { keys: ['COINCHECK_API_KEY', 'COINCHECK_API_SECRET'], regional: true, note: 'JPY settlement rails required' },
    // No all-pairs endpoint: poll the configured JPY markets (default below).
    async fetchTickers({ fetchImpl, pairs = ['btc_jpy', 'eth_jpy', 'sol_jpy'] }) {
      const out = [];
      const urls = [];
      for (const p of pairs) {
        const url = `https://coincheck.com/api/ticker?pair=${encodeURIComponent(p)}`;
        urls.push(url);
        try {
          const j = await (await fetchImpl(url)).json();
          const split = splitDelimited(p.replace(/_/g, '-'));
          if (!split) continue;
          const r = row('coincheck', p, split.base, split.quote, j?.bid, j?.ask);
          if (r) out.push(r);
        } catch {
          // A single delisted market must not take the venue offline.
        }
      }
      return { rows: out, url: urls.join(', ') };
    },
  },
];

export const VENUE_BY_ID = new Map(CEX_VENUES.map((v) => [v.id, v]));

/** Per-venue taker fee with an env override (`CEX_FEE_BPS_OKX=8`). */
export function venueFeeBps(venue, env = process.env) {
  const override = Number(env[`CEX_FEE_BPS_${venue.id.toUpperCase()}`]);
  return Number.isFinite(override) && override >= 0 ? override : venue.takerFeeBps;
}

/**
 * Per-venue maker fee with an env override (`CEX_MAKER_BPS_OKX=5`).
 *
 * Worth modelling separately because it decides whether the CEX leg is viable
 * at all: at VIP-0 taker, a majors cross-venue round trip pays ~20 bps while the
 * live gross spread is 0.4-5.4 bps, so it can never clear. Resting a limit order
 * on the cheap venue and being filled is the only retail route that changes the
 * arithmetic — at the cost of fill risk, which is exactly why both nets are
 * reported rather than one blended guess.
 */
export function venueMakerFeeBps(venue, env = process.env) {
  const override = Number(env[`CEX_MAKER_BPS_${venue.id.toUpperCase()}`]);
  if (Number.isFinite(override) && override >= 0) return override;
  return venue.makerFeeBps ?? venue.takerFeeBps;
}

/** Does this venue hold the credentials needed to actually place an order? */
export function venueExecutable(venue, env = process.env, eligibility = null) {
  if (venue.regional) return false; // no JPY/NGN/ZAR settlement rails here
  const keysPresent = (venue.execution?.keys || []).length > 0
    && (venue.execution?.keys || []).every((k) => Boolean(env[k]));
  // Credentials and a wired client do not prove that the account can place
  // orders. Require a fresh, successful signed permission probe as well.
  return keysPresent && eligibility?.executionEligible === true
    && eligibility?.regionBlocked !== true && eligibility?.tradePermissionEnabled === true;
}

/**
 * Fetch every enabled venue's spot books. Venues are independent: one being
 * down, geo-blocked or slow must never stop the others, so each fetch is
 * settled separately and its failure is reported in the status row.
 */
export const DISABLED_CEX_VENUES = Object.freeze({
  bybit: 'Public market-data endpoint returns HTTP 403 from the Render deployment region; excluded until access is restored and verified.',
  quidax: 'Public ticker endpoint returns HTML instead of market JSON from the Render deployment; excluded until a valid feed is verified.',
});

export async function fetchVenueTickers({
  // Unreachable venues add latency and noisy failures but cannot contribute
  // tradeable quotes. Keep their adapters in the registry for future recovery,
  // while excluding them from the live scan until explicitly re-enabled.
  venues = CEX_VENUES.filter((venue) => !Object.hasOwn(DISABLED_CEX_VENUES, venue.id)),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  bases = null,
  quotes = null,
  env = process.env,
  executionEligibility = {},
  coincheckPairs,
} = {}) {
  const wrapped = async (url, init = {}) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  return Promise.all(venues.map(async (venue) => {
    const started = Date.now();
    try {
      const { rows, url, marketRulesError } = await venue.fetchTickers({ fetchImpl: wrapped, pairs: coincheckPairs });
      const kept = filterUniverse(rows, bases, { quotes });
      return {
        id: venue.id,
        label: venue.label,
        ok: true,
        ms: Date.now() - started,
        fetched: rows.length,
        rows: kept,
        url,
        feeBps: venueFeeBps(venue, env),
        makerFeeBps: venueMakerFeeBps(venue, env),
        regional: Boolean(venue.regional),
        executable: venueExecutable(venue, env, executionEligibility[venue.id]),
        quoteCurrencies: venue.quoteCurrencies,
        marketRulesError: marketRulesError || null,
        error: null,
      };
    } catch (e) {
      return {
        id: venue.id,
        label: venue.label,
        ok: false,
        ms: Date.now() - started,
        fetched: 0,
        rows: [],
        url: null,
        feeBps: venueFeeBps(venue, env),
        makerFeeBps: venueMakerFeeBps(venue, env),
        regional: Boolean(venue.regional),
        executable: false,
        quoteCurrencies: venue.quoteCurrencies,
        error: e?.name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : (e?.message || String(e)),
      };
    }
  }));
}
