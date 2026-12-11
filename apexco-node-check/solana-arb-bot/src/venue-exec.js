/**
 * Per-venue spot order execution for the cross-venue (CEX↔CEX) matrix.
 *
 * The matrix compares the same pair across two venues: buy the base on the
 * venue with the cheaper ask, sell it on the venue with the richer bid. That
 * only becomes a real trade when BOTH legs can be placed as signed orders, so
 * a venue is executable here only when it has credentials AND a wired order
 * client below.
 *
 * `canExecute(venueId, env, eligibility)` is the final synchronous gate. The
 * caller must supply fresh signed permission evidence; key presence alone is
 * never enough. Binance and
 * MEXC are wired (the signed clients in binance.js and mexc.js); other venues
 * become executable the moment a client is added to FACTORIES and their keys
 * are set.
 */

import fs from 'node:fs';
import { BinanceClient } from './binance.js';
import { MexcClient } from './mexc.js';
import { GateClient } from './gate.js';
import { canonicalPair, CEX_VENUES } from './venues.js';

/** Venue symbol form from a canonical `BASE/QUOTE`. */
function venueSymbol(venueId, base, quote) {
  switch (venueId) {
    case 'okx': return `${base}-${quote}`;
    case 'gate': return `${base}_${quote}`;
    case 'coincheck': return `${base.toLowerCase()}_${quote.toLowerCase()}`;
    default: return `${base}${quote}`; // binance, bybit, bitget, mexc, luno, quidax
  }
}

/**
 * Binance spot: market BUY spends quoteQty (USDT), market SELL sells base qty.
 * The client already rounds to the symbol's filters and enforces notional floors.
 */
function binanceExecutor(env = process.env) {
  const apiKey = env.BINANCE_API_KEY || '';
  const apiSecret = env.BINANCE_API_SECRET || '';
  if (!apiKey || !apiSecret) return null;
  const client = new BinanceClient({ apiKey, apiSecret });
  return {
    venue: 'binance',
    /** Spend `quoteUsd` worth of quote to buy `base`. */
    async marketBuy({ base, quote, quoteUsd }) {
      const symbol = venueSymbol('binance', base, quote);
      const fill = await client.marketOrder({ symbol, side: 'BUY', quoteQty: Number(quoteUsd) });
      return { symbol, side: 'BUY', ...fill };
    },
    /** Sell `baseQty` units of `base` for `quote`. */
    async marketSell({ base, quote, baseQty }) {
      const symbol = venueSymbol('binance', base, quote);
      const fill = await client.marketOrder({ symbol, side: 'SELL', quantity: Number(baseQty) });
      return { symbol, side: 'SELL', ...fill };
    },
  };
}

/**
 * MEXC spot: MARKET BUY spends quoteOrderQty (USDT), MARKET SELL sells base
 * qty. The client rounds down to the symbol's published precision and refuses
 * orders under its minimums before anything is signed.
 */
function mexcExecutor(env = process.env) {
  const apiKey = env.MEXC_API_KEY || '';
  const apiSecret = env.MEXC_API_SECRET || '';
  if (!apiKey || !apiSecret) return null;
  const client = new MexcClient({ apiKey, apiSecret });
  return {
    venue: 'mexc',
    /** Spend `quoteUsd` worth of quote to buy `base`. */
    async marketBuy({ base, quote, quoteUsd }) {
      const symbol = venueSymbol('mexc', base, quote);
      const fill = await client.marketOrder({ symbol, side: 'BUY', quoteQty: Number(quoteUsd) });
      return { symbol, side: 'BUY', ...fill };
    },
    /** Sell `baseQty` units of `base` for `quote`. */
    async marketSell({ base, quote, baseQty }) {
      const symbol = venueSymbol('mexc', base, quote);
      const fill = await client.marketOrder({ symbol, side: 'SELL', quantity: Number(baseQty) });
      return { symbol, side: 'SELL', ...fill };
    },
  };
}

/**
 * Factory per venue. Add a wired client here (and its env keys in venues.js)
 * to make that venue's cross-venue rows actually placeable.
 */
const FACTORIES = {
  binance: binanceExecutor,
  mexc: mexcExecutor,
  // Gate.io is authenticated read-only for now; it has no order executor.
};

/** Build an order executor for `venueId`, or null if it has no wired client. */
export function executorFor(venueId, env = process.env) {
  const mk = FACTORIES[venueId];
  return mk ? mk(env) : null;
}

/** Only dispatch a cross-venue order when the operator explicitly armed it. */
export function crossVenueAutoExecutionAllowed({ wiredTradableCount = 0, autoTradeEnabled = false } = {}) {
  return Number(wiredTradableCount) > 0 && autoTradeEnabled === true;
}

/**
 * Fail-closed synchronous execution gate. Key presence and a wired client are
 * necessary but insufficient: callers must pass a fresh, successful
 * read-only eligibility result. No cached/default permission is trusted.
 */
export function canExecute(venueId, env = process.env, eligibility = {}) {
  return executorFor(venueId, env) != null && eligibility.executionEligible === true
    && eligibility.regionBlocked !== true && eligibility.tradePermissionEnabled === true;
}

/**
 * Compact, secret-free per-venue audit of the current scanner sweep. This is
 * built from the same fresh signed permission result passed to fetchVenueTickers
 * and the market-data result from that sweep; it is diagnostic only and never
 * grants execution permission.
 */
export function buildVenueExecutionTelemetry(credentialVenues = [], marketStatus = [], {
  disabledVenues = {},
  env = process.env,
} = {}) {
  const marketById = new Map((marketStatus || []).map((venue) => [venue.id, venue]));
  return (credentialVenues || []).map((venue) => {
    const market = marketById.get(venue.id) ?? null;
    const orderClientWired = executorFor(venue.id, env) !== null;
    const orderReady = canExecute(venue.id, env, venue);
    const reasons = [];
    if (venue.regionBlocked === true) {
      reasons.push('region blocked' + (venue.error ? ': ' + String(venue.error).slice(0, 180) : ''));
    } else if (venue.ok !== true) {
      reasons.push(String(venue.error || 'signed credential check failed').slice(0, 180));
    }
    if (venue.tradePermissionEnabled !== true) {
      const permissionWarning = (venue.warnings || []).find((warning) => /trading permission|SPOT_DEAL_WRITE/i.test(warning));
      reasons.push(permissionWarning || 'trading permission not verified');
    }
    if (!orderClientWired) reasons.push('signed order client not wired');
    if (!market) reasons.push(disabledVenues[venue.id] || 'not included in the active market-data scan');
    else if (market.ok !== true) reasons.push('market data unavailable: ' + String(market.error || 'unknown error').slice(0, 160));
    else if (market.executable !== true && venue.tradePermissionEnabled === true && venue.ok === true) {
      reasons.push('scanner did not mark venue executable');
    }
    return {
      id: venue.id,
      label: venue.label || venue.id,
      keysPresent: venue.keysPresent === true,
      credentialsValid: venue.credentialsValid === true,
      signedCheckOk: venue.ok === true,
      tradePermissionEnabled: venue.tradePermissionEnabled === true,
      regionBlocked: venue.regionBlocked === true,
      executionEligible: venue.executionEligible === true,
      orderClientWired,
      marketDataIncluded: market !== null,
      marketDataOk: market?.ok === true,
      scannerEligible: market?.executable === true,
      orderReady,
      reasons,
    };
  });
}

/**
 * The signed clients this build can prove a credential against, keyed by venue.
 * A venue listed here can answer a READ-ONLY account probe; the ones absent
 * cannot be checked without a client of their own.
 */
const CREDENTIAL_CLIENTS = {
  binance: (env) => new BinanceClient({ apiKey: env.BINANCE_API_KEY, apiSecret: env.BINANCE_API_SECRET }),
  mexc: (env) => new MexcClient({ apiKey: env.MEXC_API_KEY, apiSecret: env.MEXC_API_SECRET }),
  gate: (env) => new GateClient({ apiKey: env.GATE_API_KEY, apiSecret: env.GATE_API_SECRET }),
};

/**
 * READ-ONLY credential check for every venue the matrix knows (GET
 * /api/keys/check).
 *
 * It answers "are these keys right, and can they trade?" WITHOUT placing an
 * order: signed calls are read-only GETs to the account snapshot (Binance/MEXC
 * `/api/v3/account`) and, for MEXC, `/api/v3/apiKeyInfo`. Nothing here can move
 * funds, and nothing here returns key material, balances or raw IP values — only
 * credential presence and sanitized account/API-key permission metadata.
 *
 * Per venue:
 *   wired        - this build has a signed order client for it
 *   keysPresent  - every env var in venues.js `execution.keys` is set
 *   ok           - the signed read succeeded (only attempted when both hold)
 *   warnings     - permission surprises worth acting on (withdrawal enabled,
 *                  trading disabled)
 */
/**
 * Classify a signed-call failure that is about the HOST's location, not the
 * keys or the market. Binance answers HTTP 451 with "restricted location" from
 * regions it does not serve while its public book endpoints stay readable, so
 * a keyed venue can look "executable" and still be unable to place anything.
 * Returns a short label, or null when the error is not a region block.
 */
/**
 * Fail-closed order eligibility derived from read-only venue metadata.
 * Authentication alone never makes a venue executable. Unknown permissions,
 * disabled trading, or a region restriction must all remain non-executable.
 */
export function classifyVenueExecutionEligibility(venueId, acct = {}, error = null) {
  const regionBlocked = Boolean(regionBlockError(error));
  let tradePermissionEnabled = false;
  if (venueId === 'binance') {
    tradePermissionEnabled = acct.canTrade === true;
  } else if (venueId === 'mexc') {
    tradePermissionEnabled = acct.spotTradingPermissionEnabled === true
      && acct.apiKeyStatus === 'VALID'
      && acct.canTrade !== false;
  } else if (venueId === 'gate') {
    // Read-only account authentication is not proof of order permission.
    tradePermissionEnabled = false;
  }
  return {
    credentialsValid: !error,
    tradePermissionEnabled,
    regionBlocked,
    executionEligible: !error && !regionBlocked && tradePermissionEnabled,
  };
}

export function regionBlockError(error) {
  const msg = String(error?.message ?? error ?? '');
  if (!msg) return null;
  if (/HTTP\s*451/i.test(msg) || /unavailable for legal reasons/i.test(msg)) return 'HTTP 451 geo-block';
  if (/refuses requests from this host/i.test(msg)) return 'region-blocked';
  if (/restricted location|not available in your (country|region)/i.test(msg)) return 'region-blocked';
  return null;
}

/**
 * Why a key that "is set in the dashboard" never reaches the process.
 *
 * The failure this exists for is a NAME the code does not read: MEXC_API_KEY,
 * MEXCAPIKEY, MEXC_KEY and MEXC_SECRET_KEY all look identical in a hosting UI
 * and only the first one works. The old diagnostic filtered names by
 * `^(MEXC|BINANCE)_`, so a mistyped name was invisible — the one case it needed
 * to show. Reports names and value SHAPES (present/empty + length); never values.
 */
export function envKeyAudit(env = process.env, { envFile = '.env' } = {}) {
  const norm = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const names = Object.keys(env);
  const expected = [];
  const seen = new Set();
  for (const v of CEX_VENUES) {
    for (const key of v.execution?.keys ?? []) {
      if (seen.has(key)) continue;
      seen.add(key);
      const exact = Object.prototype.hasOwnProperty.call(env, key);
      const value = exact ? String(env[key] ?? '') : '';
      const alias = exact ? null : (names.find((n) => norm(n) === norm(key)) ?? null);
      expected.push({
        venue: v.id,
        name: key,
        // 'set' | 'empty' | 'wrong-spelling' (a lookalike name exists) | 'missing'
        state: exact ? (value.trim() ? 'set' : 'empty') : (alias ? 'wrong-spelling' : 'missing'),
        foundAs: alias,
        chars: exact ? value.trim().length : 0,
        present: exact && value.trim() !== '',
      });
    }
  }
  const expectedNames = new Set(expected.map((e) => e.name));
  const venueLike = names
    .filter((n) => /(mexc|binance|okx|bybit|bitget|gate|coincheck|luno|quidax)/i.test(n))
    .sort();
  const nearMisses = venueLike
    .filter((n) => !expectedNames.has(n))
    .map((n) => ({
      name: n,
      normalisedAs: expected.find((e) => norm(e.name) === norm(n))?.name ?? null,
    }));
  // index.js loads .env into process.env without overriding it, so a venue key
  // that exists ONLY in the file means the host environment never applied.
  let dotenv = { present: false, venueNames: [] };
  try {
    const txt = fs.readFileSync(envFile, 'utf8');
    const venueNames = txt.split(/\r?\n/)
      .map((l) => (l.match(/^\s*([A-Za-z0-9_]+)\s*=/) ?? [])[1])
      .filter((k) => k && /(mexc|binance)/i.test(k))
      .sort();
    dotenv = { present: true, venueNames };
  } catch { /* no .env in the container: the host env is the only source */ }
  return {
    envCount: names.length,
    expected,
    venueLikeNames: venueLike,
    nearMisses,
    dotenv,
    // Presence booleans only: enough to tell "this is the Render process" from
    // "this is some other instance reading a different environment".
    platform: {
      render: Boolean(env.RENDER),
      renderServiceIdSet: Boolean(env.RENDER_SERVICE_ID),
      renderServiceNameSet: Boolean(env.RENDER_SERVICE_NAME),
      instanceIdSet: Boolean(env.RENDER_INSTANCE_ID),
    },
  };
}

export async function credentialCheck(env = process.env) {
  const venues = [];
  for (const v of CEX_VENUES) {
    const keys = v.execution?.keys ?? [];
    const missing = keys.filter((k) => !String(env[k] ?? '').trim());
    const wired = Boolean(CREDENTIAL_CLIENTS[v.id]);
    const entry = {
      id: v.id,
      label: v.label ?? v.id,
      wired,
      readOnly: true,
      keysPresent: keys.length > 0 && missing.length === 0,
      requiredKeys: keys,
      missingKeys: missing,
    };
    if (!keys.length) {
      venues.push({ ...entry, ok: false, error: 'no credential path for this venue' });
      continue;
    }
    if (missing.length) {
      venues.push({ ...entry, ok: false, error: 'keys not set: ' + missing.join(', ') });
      continue;
    }
    if (!wired) {
      venues.push({ ...entry, ok: false, error: 'keys present but no signed client is wired in this build' });
      continue;
    }
    try {
      const acct = await CREDENTIAL_CLIENTS[v.id](env).keyCheck();
      const eligibility = classifyVenueExecutionEligibility(v.id, acct);
      const warnings = [];
      if (acct.canTrade === false) warnings.push(v.id.toUpperCase() + ' account reports canTrade=false — spot trading is disabled at account level');
      if (acct.apiKeyStatus && acct.apiKeyStatus !== 'VALID') warnings.push(v.id.toUpperCase() + ' API key status is ' + acct.apiKeyStatus);
      if (acct.accountReadVerified === true) warnings.push('Gate.io signed spot-account read passed; order permission is intentionally unverified');
      if (acct.spotTradingPermissionEnabled === false) warnings.push('API key does not include SPOT_DEAL_WRITE');
      if (acct.withdrawalPermissionEnabled === true) warnings.push('API key includes withdrawal-write permission — remove it');
      if (acct.transferPermissionEnabled === true) warnings.push('API key includes transfer-write permission — remove it');
      if (acct.ipWhitelistConfigured === false) warnings.push('API key has no IP allowlist configured');
      // Permission metadata only: never return balances, key identifiers or raw IP values.
      const permissions = {
        accountReadVerified: acct.accountReadVerified === true,
        canTrade: typeof acct.canTrade === 'boolean' ? acct.canTrade : null,
        accountCanWithdraw: typeof acct.accountCanWithdraw === 'boolean' ? acct.accountCanWithdraw : null,
        canDeposit: typeof acct.canDeposit === 'boolean' ? acct.canDeposit : null,
        accountType: typeof acct.accountType === 'string' ? acct.accountType : null,
        accountPermissions: Array.isArray(acct.accountPermissions) ? acct.accountPermissions.filter((p) => typeof p === 'string').slice(0, 20) : null,
        apiKeyStatus: acct.apiKeyStatus ?? null,
        apiKeyPermissions: Array.isArray(acct.apiKeyPermissions) ? acct.apiKeyPermissions.slice(0, 30) : null,
        spotTradingPermissionEnabled: acct.spotTradingPermissionEnabled ?? null,
        withdrawalPermissionEnabled: acct.withdrawalPermissionEnabled ?? null,
        transferPermissionEnabled: acct.transferPermissionEnabled ?? null,
        ipWhitelistConfigured: acct.ipWhitelistConfigured ?? null,
        apiKeyValidityDays: Number.isFinite(Number(acct.apiKeyValidityDays)) ? Number(acct.apiKeyValidityDays) : null,
      };
      if (!eligibility.tradePermissionEnabled) warnings.push('Trading permission is not confirmed; venue is not order-ready');
      venues.push({ ...entry, ok: true, ...permissions, ...eligibility, tradeReady: eligibility.executionEligible, warnings });
    } catch (e) {
      const error = String(e?.message || e).slice(0, 300);
      const eligibility = classifyVenueExecutionEligibility(v.id, {}, error);
      venues.push({ ...entry, ok: false, ...eligibility, tradeReady: false, error });
    }
  }
  const checked = venues.filter((v) => v.keysPresent);
  return {
    ok: checked.length > 0 && checked.every((v) => v.ok === true),
    readOnly: true,
    checkedAt: new Date().toISOString(),
    checkedVenues: checked.map((v) => v.id),
    venues,
  };
}

/**
 * Resolve the base/quote of a matrix row. Rows carry `base`/`quote`; fall back
 * to parsing the canonical pair string so older rows still work.
 */
export function rowAssets(row) {
  if (row?.base && row?.quote) return { base: row.base, quote: row.quote };
  const p = canonicalPair(row?.pair || '');
  if (!p) return { base: null, quote: null };
  const [base, quote] = p.split('/');
  return { base, quote };
}
