/**
 * Isolated same-venue CEX scalp evaluator.
 *
 * Pure calculation only: no fetch, credentials, exchange clients, wallet,
 * signing, persistence, or order submission. A caller supplies repeated public
 * depth snapshots and a later exit snapshot. Results are paper signals only.
 */

const finitePositive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
const round = (v, d = 8) => Number(v.toFixed(d));

function validLevels(levels, side) {
  if (!Array.isArray(levels) || levels.length === 0) return false;
  let previous = side === 'asks' ? 0 : Number.POSITIVE_INFINITY;
  for (const level of levels) {
    if (!Array.isArray(level) || !finitePositive(level[0]) || !finitePositive(level[1])) return false;
    const px = Number(level[0]);
    if (side === 'asks' ? px < previous : px > previous) return false;
    previous = px;
  }
  return true;
}

function buyFromAsks(asks, quoteBudgetUsd) {
  let remaining = quoteBudgetUsd;
  let qty = 0;
  let spent = 0;
  for (const [priceRaw, qtyRaw] of asks) {
    const price = Number(priceRaw);
    const availableQty = Number(qtyRaw);
    const takeQty = Math.min(availableQty, remaining / price);
    if (takeQty <= 0) continue;
    const cost = takeQty * price;
    qty += takeQty;
    spent += cost;
    remaining -= cost;
    if (remaining <= 1e-9) break;
  }
  return { qty, spent, complete: remaining <= 1e-7 };
}

function sellIntoBids(bids, baseQty) {
  let remaining = baseQty;
  let proceeds = 0;
  for (const [priceRaw, qtyRaw] of bids) {
    const takeQty = Math.min(Number(qtyRaw), remaining);
    if (takeQty <= 0) continue;
    proceeds += takeQty * Number(priceRaw);
    remaining -= takeQty;
    if (remaining <= 1e-9) break;
  }
  return { proceeds, complete: remaining <= 1e-7 };
}

/**
 * @param {object} input
 * @param {Array<{venue:string,symbol:string,atMs:number,asks:Array,bids:Array,feeBps:number}>} input.entrySnapshots
 * @param {{venue:string,symbol:string,atMs:number,bids:Array}} input.exitSnapshot
 * @param {number} input.sizeUsd Total entry budget INCLUDING buy fee.
 * @param {number} input.nowMs Evaluation clock (injectable for deterministic tests).
 */
export function evaluatePaperScalp({
  entrySnapshots = [],
  exitSnapshot = null,
  sizeUsd = 20,
  nowMs = Date.now(),
  entryDecisionAtMs = nowMs,
  minConfirmations = 3,
  minConfirmSpanMs = 2_000,
  maxConfirmSpanMs = 4_000,
  maxHoldMs = 30_000,
  maxEntryAgeMs = 5_000,
  maxExitAgeMs = 2_000,
  minBaseQty = 10,
  minNetUsd = 0.02,
  minNetBps = 10,
  slippageBufferBps = 5,
} = {}) {
  const reasons = [];
  const reject = (reason) => ({ accepted: false, paperOnly: true, liveOrderSent: false, reasons: [reason] });
  if (!Array.isArray(entrySnapshots) || entrySnapshots.length < minConfirmations) return reject('insufficient_entry_confirmations');
  if (!exitSnapshot) return reject('missing_exit_snapshot');
  if (!finitePositive(sizeUsd)) return reject('invalid_size');
  const entries = [...entrySnapshots].sort((a, b) => Number(a?.atMs) - Number(b?.atMs));
  const first = entries[0];
  const latest = entries[entries.length - 1];
  if (!first?.venue || !first?.symbol || entries.some((s) => s?.venue !== first.venue || s?.symbol !== first.symbol)) {
    return reject('entry_identity_mismatch');
  }
  if (entries.some((s) => !Number.isFinite(Number(s.atMs)) || !validLevels(s.asks, 'asks'))) return reject('invalid_entry_depth');
  const confirmationSpanMs = Number(latest.atMs) - Number(first.atMs);
  if (confirmationSpanMs < minConfirmSpanMs) return reject('confirmation_window_too_short');
  if (confirmationSpanMs > maxConfirmSpanMs) return reject('confirmation_window_too_long');
  if (!Number.isFinite(Number(entryDecisionAtMs)) || Number(entryDecisionAtMs) < Number(latest.atMs)
    || Number(entryDecisionAtMs) - Number(latest.atMs) > maxEntryAgeMs) return reject('stale_entry_book');
  if (exitSnapshot.venue !== first.venue || exitSnapshot.symbol !== first.symbol) return reject('exit_identity_mismatch');
  const holdMs = Number(exitSnapshot.atMs) - Number(latest.atMs);
  if (!Number.isFinite(Number(exitSnapshot.atMs)) || holdMs < 0 || holdMs > maxHoldMs
    || nowMs - Number(exitSnapshot.atMs) < 0 || nowMs - Number(exitSnapshot.atMs) > maxExitAgeMs) return reject('stale_or_out_of_order_exit_book');
  if (!validLevels(exitSnapshot.bids, 'bids')) return reject('invalid_exit_depth');

  const feeBps = Number(latest.feeBps);
  const exitFeeBps = Number(exitSnapshot.feeBps ?? feeBps);
  if (!Number.isFinite(feeBps) || feeBps < 0 || !Number.isFinite(exitFeeBps) || exitFeeBps < 0
    || feeBps >= 10_000 || exitFeeBps >= 10_000) return reject('invalid_fee_schedule');

  // Reserve the buy fee inside the requested budget; no hidden over-spend.
  const buyBudget = sizeUsd / (1 + feeBps / 10_000);
  const buy = buyFromAsks(latest.asks, buyBudget);
  if (!buy.complete || !(buy.qty > 0)) return reject('insufficient_entry_depth');
  if (buy.qty < minBaseQty) return reject('below_minimum_whole_token_quantity');

  const sell = sellIntoBids(exitSnapshot.bids, buy.qty);
  if (!sell.complete) return reject('insufficient_exit_depth');
  const buyFeeUsd = buy.spent * feeBps / 10_000;
  const sellFeeUsd = sell.proceeds * exitFeeBps / 10_000;
  const grossUsd = sell.proceeds - buy.spent;
  const feesUsd = buyFeeUsd + sellFeeUsd;
  const slippageReserveUsd = sizeUsd * Math.max(0, Number(slippageBufferBps) || 0) / 10_000;
  const netUsd = grossUsd - feesUsd - slippageReserveUsd;
  const netBps = netUsd / sizeUsd * 10_000;
  if (netUsd < minNetUsd) reasons.push('net_profit_below_usd_floor');
  if (netBps < minNetBps) reasons.push('net_profit_below_bps_floor');

  return {
    accepted: reasons.length === 0,
    paperOnly: true,
    liveOrderSent: false,
    venue: first.venue,
    symbol: first.symbol,
    sizeUsd: round(sizeUsd, 4),
    baseQty: round(buy.qty, 10),
    buyVwap: round(buy.spent / buy.qty, 10),
    sellVwap: round(sell.proceeds / sellQtySafe(buy.qty), 10),
    grossUsd: round(grossUsd, 6),
    buyFeeUsd: round(buyFeeUsd, 6),
    sellFeeUsd: round(sellFeeUsd, 6),
    slippageReserveUsd: round(slippageReserveUsd, 6),
    netUsd: round(netUsd, 6),
    netBps: round(netBps, 2),
    confirmations: entries.length,
    confirmationSpanMs,
    holdMs,
    entryAtMs: Number(latest.atMs),
    exitAtMs: Number(exitSnapshot.atMs),
    reasons,
    execution: 'paper_signal_only_no_order_api_access',
  };
}

function sellQtySafe(qty) {
  return qty > 0 ? qty : 1;
}
