/**
 * Quote-asset units for every number a human reads.
 *
 * The engine's math stays in basis points — a spread of 0.25% is a bps number,
 * and the fixed-cost/impact model in sizer.js only makes sense that way. What
 * changes here is REPORTING: an edge is now shown as the amount the pair
 * actually pays out, in the asset the pair is quoted in (`X/SOL` pairs report
 * SOL, `X/USDT` pairs report USDT), so "+25 bps" reads as "+0.000250 SOL" that
 * can be compared against the wallet balance without a mental conversion.
 *
 * The conversion is exact and needs no price oracle for the quote side:
 *   profit(quote) = notionalUsd / quotePriceUsd × netBps / 10_000
 * with SOL as the only quote asset that has a price (stables are $1 by
 * definition, and SOL/USDC is settled to ~1:1 in the same wallet).
 */

/** Fallback SOL price when no live price has been fetched yet. */
export const FALLBACK_SOL_USD = 160;

/** The asset a pair's P&L is denominated in ('BONK/SOL' -> 'SOL'). */
export function quoteAsset(pair) {
  const q = typeof pair === 'string' ? String(pair).split('/')[1] : pair?.quote;
  return q || 'USDT';
}

/** USD price of one unit of a quote asset (stables are $1). */
export function quotePriceUsd(quote, solPriceUsd) {
  if (quote !== 'SOL') return 1;
  const px = Number(solPriceUsd);
  return px > 0 ? px : FALLBACK_SOL_USD;
}

/** Trade notional, expressed in the pair's own quote asset. */
export function usdToQuote(sizeUsd, quote, solPriceUsd) {
  const usd = Number(sizeUsd);
  if (!Number.isFinite(usd)) return null;
  return usd / quotePriceUsd(quote, solPriceUsd);
}

/** Quote-asset amount back to a USD notional. */
export function quoteToUsd(amount, quote, solPriceUsd) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  return n * quotePriceUsd(quote, solPriceUsd);
}

/**
 * An edge in bps -> the profit it pays on `sizeUsd`, in the pair's quote
 * asset. This is the single conversion behind every reported number.
 */
export function edgeInQuote(netBps, sizeUsd, quote, solPriceUsd) {
  const bps = Number(netBps);
  if (!Number.isFinite(bps)) return null;
  const size = usdToQuote(sizeUsd, quote, solPriceUsd);
  if (size === null) return null;
  return (bps / 10_000) * size;
}

/**
 * A target amount in the quote asset -> the bps floor that produces it at this
 * notional. Lets a floor be entered as "0.00025 SOL" and still be enforced by
 * the bps-based scanner.
 */
export function quoteToBps(amount, sizeUsd, quote, solPriceUsd) {
  const size = usdToQuote(sizeUsd, quote, solPriceUsd);
  if (!(size > 0)) return null;
  return (Number(amount) / size) * 10_000;
}

/** Decimals that keep a small amount readable without showing noise. */
export function quoteDecimals(amount, quote) {
  const abs = Math.abs(Number(amount) || 0);
  if (quote === 'SOL') return abs >= 1 ? 4 : 6;
  return abs >= 1000 ? 2 : abs >= 1 ? 3 : 4;
}

/** "+0.000250 SOL" / "0.420 USDT" — never throws, never prints NaN. */
export function fmtQuote(amount, quote, { sign = false, decimals = null } = {}) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '—';
  const dp = decimals ?? quoteDecimals(n, quote);
  return `${sign && n > 0 ? '+' : ''}${n.toFixed(dp)} ${quote}`;
}

/**
 * The same edge reported the three ways an operator wants it, computed once:
 *   { bps, quote, amount, text, profitUsd, sizeUsd }
 * `text` is the display string ("+0.000312 SOL").
 */
export function edgeReport({ netBps, sizeUsd, quote, solPriceUsd, sign = true }) {
  const bps = Number(netBps);
  const amount = edgeInQuote(bps, sizeUsd, quote, solPriceUsd);
  const usd = amount === null ? null : quoteToUsd(amount, quote, solPriceUsd);
  return {
    bps: Number.isFinite(bps) ? bps : null,
    quote,
    amount,
    usd,
    sizeUsd: Number(sizeUsd) || null,
    text: amount === null ? '—' : fmtQuote(amount, quote, { sign: sign && bps > 0 }),
  };
}
