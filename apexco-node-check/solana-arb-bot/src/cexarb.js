/**
 * CEX–CEX arbitrage scanner.
 *
 * Takes the per-venue book snapshots from `venues.js` and finds the pairs where
 * one venue's ASK is below another venue's BID — the only shape that is an
 * arbitrage rather than a rounding artifact. Both legs are taker orders, so both
 * venues' taker fees are charged before a row is allowed to call itself
 * profitable.
 *
 * Pure functions on purpose: no fetch, no config, no clock. The bot feeds live
 * snapshots in; the smoke suite feeds fixtures in. That is the whole reason the
 * numbers here can be trusted at all — cross-venue "spreads" on thin books are
 * the single easiest way to fabricate a fake edge.
 *
 * TWO INVENTORY MODELS, both reported, because they answer different questions:
 *  - `netBps` / `netUsd`: BOTH venues already hold the assets (inventory split
 *    in advance). Only taker fees are charged. This is the steady state the bot
 *    aims for — Binance holds USDT, the wallet holds SOL, and no transfer is
 *    needed per trade.
 *  - `netUsdAfterTransfer`: the same trade minus one rebalance (withdrawal fee
 *    plus transfer) when inventory is NOT split. A row that is +8 bps but needs
 *    a $1 transfer on a $20 size is a LOSS, and only this column shows it.
 */

import { FIAT_QUOTES } from './venues.js';

/** Assets treated as ~1:1 USD for sizing. Everything else is priced off its SOL/USDT book. */
export const STABLE_QUOTES = ['USDT', 'USDC', 'FDUSD', 'TUSD', 'BUSD', 'USDP', 'DAI', 'USD'];

const round = (n, d = 2) => (Number.isFinite(n) ? Number(n.toFixed(d)) : null);

/** Quote USD value of 1 unit, from a stable-quote book. Fallback: configured. */
export function quoteUsdValue(quote, rows) {
  if (STABLE_QUOTES.includes(quote)) return 1;
  const direct = rows.find((r) => r.base === quote && STABLE_QUOTES.includes(r.quote));
  if (direct) return direct.bid;
  const viaSol = rows.find((r) => r.base === quote && r.quote === 'SOL');
  const solUsd = rows.find((r) => r.base === 'SOL' && STABLE_QUOTES.includes(r.quote))?.bid;
  if (viaSol && solUsd) return viaSol.bid * solUsd;
  return null;
}

/**
 * Every ordered venue pair for one canonical pair.
 * `feeBps` comes from the venue status row so an env override is honoured.
 */
function comparePair(pair, byVenue, { sizeUsd, maxEdgeBps }) {
  const venues = [...byVenue.keys()];
  const out = [];
  for (const buyVenue of venues) {
    for (const sellVenue of venues) {
      if (buyVenue === sellVenue) continue;
      const buy = byVenue.get(buyVenue);
      const sell = byVenue.get(sellVenue);
      const grossBps = ((sell.bid - buy.ask) / buy.ask) * 10_000;
      const feeBps = buy.feeBps + sell.feeBps;
      const netBps = grossBps - feeBps;
      const netUsd = (netBps / 10_000) * sizeUsd;
      // Maker mode: both legs rest as limit orders, so each pays the maker fee
      // instead of the taker fee. Optimistic by construction (it assumes both
      // fills without the price walking away), which is why it is a separate
      // column and never the one that decides `tradable`.
      const makerFeeBps = (buy.makerFeeBps ?? buy.feeBps) + (sell.makerFeeBps ?? sell.feeBps);
      const netBpsMaker = grossBps - makerFeeBps;
      // A cross-venue edge wider than maxEdgeBps on a listed pair is a data
      // artifact (stale book, wrong decimals, a market that is halted on one
      // side), never a tradable spread: real inter-exchange dislocations on
      // majors are single-digit bps and are eaten in milliseconds.
      const implausible = grossBps > maxEdgeBps || grossBps < -maxEdgeBps;
      out.push({
        pair,
        base: buy.base,
        quote: buy.quote,
        buyVenue,
        sellVenue,
        buyAsk: buy.ask,
        sellBid: sell.bid,
        buyVenueSymbol: buy.venueSymbol,
        sellVenueSymbol: sell.venueSymbol,
        buyAskQty: buy.askQty ?? null,
        sellBidQty: sell.bidQty ?? null,
        requiredBaseQty: round(sizeUsd / buy.ask, 8),
        depthVerified: Number.isFinite(Number(buy.askQty)) && Number(buy.askQty) >= sizeUsd / buy.ask
          && Number.isFinite(Number(sell.bidQty)) && Number(sell.bidQty) >= sizeUsd / buy.ask,
        buyMinQty: buy.minQty ?? null,
        sellMinQty: sell.minQty ?? null,
        buyMinNotionalUsd: buy.minNotionalUsd ?? null,
        sellMinNotionalUsd: sell.minNotionalUsd ?? null,
        marketRulesVerified: Number.isFinite(Number(buy.minQty)) && Number(buy.minQty) > 0
          && Number.isFinite(Number(sell.minQty)) && Number(sell.minQty) > 0
          && Number.isFinite(Number(buy.minNotionalUsd)) && Number(buy.minNotionalUsd) > 0
          && Number.isFinite(Number(sell.minNotionalUsd)) && Number(sell.minNotionalUsd) > 0,
        grossBps: round(grossBps, 2),
        feeBps,
        makerFeeBps,
        netBps: round(netBps, 2),
        netBpsMaker: round(netBpsMaker, 2),
        netUsd: round(netUsd, 6),
        netUsdMaker: round((netBpsMaker / 10_000) * sizeUsd, 6),
        sizeUsd,
        implausible,
      });
    }
  }
  return out;
}

/**
 * Scan a set of venue snapshots for cross-venue arbitrage.
 *
 * @param statuses  rows from fetchVenueTickers (ok flag, rows, feeBps, ...)
 * @param opts.bases     restrict to these base assets (default: everything seen)
 * @param opts.quotes    restrict to these quote assets
 * @param opts.minNetBps profitable threshold (default 15)
 * @param opts.sizeUsd   notional per evaluation (default 20)
 * @param opts.maxEdgeBps artifact cap (default 300)
 * @param opts.minQuoteUsd stable-coin value a quote must be worth to be sized (default: regional quotes skipped)
 * @param opts.transferCostUsd rebalance cost charged against `netUsdAfterTransfer`
 */
export function scanCrossVenue(statuses, {
  bases = null,
  quotes = null,
  minNetBps = 15,
  minNetUsd = 0.01,
  sizeUsd = 20,
  maxEdgeBps = 300,
  transferCostUsd = 0,
  includeRegional = true,
  topPerPair = 2,
  limit = 200,
} = {}) {
  const wantBases = bases ? new Set([...bases].map((b) => String(b).toUpperCase())) : null;
  const wantQuotes = quotes ? new Set([...quotes].map((q) => String(q).toUpperCase())) : null;

  // pair -> venue -> best row (a venue could theoretically list it twice).
  const index = new Map();
  const allRows = [];
  for (const st of statuses) {
    if (!st.ok) continue;
    for (const r of st.rows) {
      const isRegional = FIAT_QUOTES.includes(r.quote) || st.regional;
      if (isRegional && !includeRegional) continue;
      if (wantBases && !wantBases.has(r.base)) continue;
      if (wantQuotes && !wantQuotes.has(r.quote)) continue;
      allRows.push({ ...r, feeBps: st.feeBps, makerFeeBps: st.makerFeeBps ?? st.feeBps, regional: isRegional, venueExecutable: st.executable });
      const pair = `${r.base}/${r.quote}`;
      if (!index.has(pair)) index.set(pair, new Map());
      const perVenue = index.get(pair);
      const prev = perVenue.get(r.venue);
      if (!prev || r.bid > prev.bid) perVenue.set(r.venue, { ...r, feeBps: st.feeBps, makerFeeBps: st.makerFeeBps ?? st.feeBps, executable: st.executable, regional: isRegional });
    }
  }

  const rows = [];
  let comparisons = 0;
  for (const [pair, byVenue] of index) {
    if (byVenue.size < 2) continue; // no second venue => not a cross-venue trade
    const candidates = comparePair(pair, byVenue, { sizeUsd, maxEdgeBps });
    comparisons += candidates.length;
    candidates.sort((a, b) => b.netBps - a.netBps);

    for (const c of candidates.slice(0, topPerPair)) {
      const buySide = byVenue.get(c.buyVenue);
      const sellSide = byVenue.get(c.sellVenue);
      const regional = Boolean(buySide.regional || sellSide.regional);
      const reasons = [];
      if (regional) {
        // Two different situations, and saying "regional venue" for both was
        // wrong: a fiat QUOTE (USDT/BRL on Binance and Bybit) is a global venue
        // with a fiat book, while a regional VENUE (Coincheck, Luno's ZAR/NGN
        // markets) is a local exchange. Both need settlement rails we do not
        // hold; neither is an FX conversion, because both legs share a quote.
        const fiatQuote = buySide.quote && FIAT_QUOTES.includes(buySide.quote) ? buySide.quote : null;
        const viaVenue = buySide.regional || sellSide.regional;
        reasons.push(fiatQuote
          ? `both legs quote ${fiatQuote} — a fiat book: no FX leg, but no ${fiatQuote} settlement rails either`
          : `regional venue (${viaVenue ? 'local exchange' : 'fiat book'}) — no local settlement rails`);
      }
      if (c.implausible) reasons.push(`edge beyond the ${maxEdgeBps} bps artifact cap`);
      if (c.netBps < minNetBps) reasons.push(`${c.netBps} bps net is below the ${minNetBps} bps floor`);
      if (c.netUsd < minNetUsd) reasons.push(`$${c.netUsd} net is below the $${minNetUsd} floor`);
      if (!buySide.executable) reasons.push(`buy leg on ${c.buyVenue} is scan-only (no API keys)`);
      if (!sellSide.executable) reasons.push(`sell leg on ${c.sellVenue} is scan-only (no API keys)`);
      if (!c.depthVerified) reasons.push("top-of-book depth is missing or insufficient for the requested base quantity");
      if (!c.marketRulesVerified) {
        reasons.push("exchange minimum-order filters are unavailable for one or both legs");
      } else {
        if (c.requiredBaseQty < c.buyMinQty) reasons.push(`buy quantity is below ${c.buyVenue} minimum base quantity`);
        if (c.requiredBaseQty < c.sellMinQty) reasons.push(`sell quantity is below ${c.sellVenue} minimum base quantity`);
        if (sizeUsd < c.buyMinNotionalUsd) reasons.push(`buy notional is below ${c.buyVenue} minimum order value`);
        if (c.requiredBaseQty * c.sellBid < c.sellMinNotionalUsd) reasons.push(`sell notional is below ${c.sellVenue} minimum order value`);
      }

      const transferCost = Number.isFinite(Number(transferCostUsd)) ? Math.max(0, Number(transferCostUsd)) : Number.POSITIVE_INFINITY;
      const netUsdAfterTransfer = round(c.netUsd - transferCost, 6);
      if (transferCost > 0 && (!Number.isFinite(netUsdAfterTransfer) || netUsdAfterTransfer < minNetUsd)) {
        reasons.push(`net after rebalance cost (${netUsdAfterTransfer}) is below the ${minNetUsd} USD floor`);
      }
      // A regional row here is always the SAME quote on two venues that we hold
      // no settlement rails for (JPY on Coincheck vs JPY on Binance, say). No FX
      // conversion is involved — the blocker is purely settlement, which is a
      // different problem from the cross-currency table in scanRegionalCross.
      rows.push({
        ...c,
        regional,
        executable: Boolean(buySide.executable && sellSide.executable),
        netUsdAfterTransfer,
        needsTransfer: transferCostUsd > 0,
        tradable: reasons.length === 0,
        reasons,
        venues: [c.buyVenue, c.sellVenue],
        asOf: Date.now(),
      });
    }
  }

  rows.sort((a, b) => b.netBps - a.netBps);
  const tradable = rows.filter((r) => r.tradable);
  return {
    rows: rows.slice(0, limit),
    tradable,
    makerTradable: rows.filter((r) => r.netBpsMaker >= minNetBps && !r.implausible && !r.regional),
    scanned: {
      pairs: index.size,
      multiVenuePairs: [...index.values()].filter((m) => m.size >= 2).length,
      comparisons,
      rows: allRows.length,
      venues: statuses.filter((s) => s.ok).length,
    },
    best: rows[0] || null,
  };
}

/**
 * Regional (fiat-quoted) rows are NOT executable from here, but they are still
 * informative: a base quoted in JPY on Coincheck and in USDT on Binance implies
 * an FX rate, and its deviation from the median implied rate across all bases is
 * the size of the cross-currency dislocation. Reported as context, never traded.
 */
export function scanRegionalCross(statuses, { reference = null, minDeviationBps = 50 } = {}) {
  const byBase = new Map();
  for (const st of statuses) {
    if (!st.ok) continue;
    for (const r of st.rows) {
      if (!byBase.has(r.base)) byBase.set(r.base, { usd: [], fiat: [] });
      const bucket = byBase.get(r.base);
      if (STABLE_QUOTES.includes(r.quote)) bucket.usd.push({ ...r, venue: st.id });
      else if (FIAT_QUOTES.includes(r.quote)) bucket.fiat.push({ ...r, venue: st.id });
    }
  }
  const implied = [];
  for (const [base, { usd, fiat }] of byBase) {
    if (!usd.length || !fiat.length) continue;
    const u = usd.sort((a, b) => b.bid - a.bid)[0];
    for (const f of fiat) {
      const mid = (f.bid + f.ask) / 2;
      const impliedFx = mid / ((u.bid + u.ask) / 2); // local units per USD
      implied.push({
        base, usdVenue: u.venue, fiatVenue: f.venue, fiatQuote: f.quote,
        impliedFx: round(impliedFx, 6),
        // The two books that produced it, so a reader can re-derive the number.
        fiatBid: f.bid, fiatAsk: f.ask, usdBid: u.bid, usdAsk: u.ask,
      });
    }
  }
  const byQuote = new Map();
  for (const r of implied) {
    if (!byQuote.has(r.fiatQuote)) byQuote.set(r.fiatQuote, []);
    byQuote.get(r.fiatQuote).push(r.impliedFx);
  }
  const ref = reference || {};
  const rows = implied.map((r) => {
    const others = (byQuote.get(r.fiatQuote) || []).filter((v) => v !== r.impliedFx).sort((a, b) => a - b);
    const median = others.length
      ? others[Math.floor(others.length / 2)]
      : (ref[r.fiatQuote] ?? r.impliedFx);
    const deviationBps = ((r.impliedFx - median) / median) * 10_000;
    return {
      ...r,
      referenceFx: round(median, 6),
      referenceSource: others.length ? 'median across listed bases' : (ref[r.fiatQuote] ? 'configured' : 'self'),
      deviationBps: round(deviationBps, 1),
      interesting: Math.abs(deviationBps) >= minDeviationBps,
      executable: false,
      reason: 'cross-currency leg — no FX conversion/settlement rails configured',
    };
  });
  rows.sort((a, b) => Math.abs(b.deviationBps) - Math.abs(a.deviationBps));
  return { rows, implied: implied.length };
}

/** One-line-per-venue health summary for the dashboard/API. */
export function venueHealth(statuses) {
  return statuses.map((s) => ({
    id: s.id,
    label: s.label,
    ok: s.ok,
    pairs: s.rows.length,
    ms: s.ms,
    error: s.error,
    regional: s.regional,
    executable: s.executable,
    // Both fees, not just the taker one: the UI prints them side by side, and a
    // missing maker fee silently fell back to the taker rate (Luno showed
    // 20/20 while its maker rate is 10 — the number that decides whether the
    // CEX leg can work at all).
    feeBps: s.feeBps,
    makerFeeBps: s.makerFeeBps ?? s.feeBps,
    url: s.url,
  }));
}
