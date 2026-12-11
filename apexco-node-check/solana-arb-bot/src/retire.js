/**
 * Auto-retirement: stop spending quotes on a pair that provably cannot pay.
 *
 * WHY THIS EXISTS
 * The rotation prices one pair per cycle out of a fixed Jupiter budget, so a
 * pair whose venues never diverge enough to cover its own floor takes quotes
 * away from every pair that can. The replay harness answers that question
 * offline ("peak gr" vs "need gr" in `scripts/replay-gate.mjs`); this module is
 * the same judgement, made live from the scans the bot already performed.
 *
 * THE JUDGEMENT, AND WHY IT IS DELIBERATELY HARD TO MAKE
 * A pair is retired only when its BEST recorded gross gap is still under what
 * its FLOOR needs — and the need is computed at the LARGEST size the bot may
 * trade, where the fixed fee (priority + Jito tip) is the smallest share of the
 * notional. So:
 *
 *   - a pair that is merely too small at its current size is NOT retired: the
 *     size planner may still find a rung where it pays;
 *   - a pair that once quoted a wide gap is NOT retired while that sample is in
 *     the window, because the gap can come back;
 *   - a pair that has never been priced is NOT retired (no evidence, no verdict);
 *   - a retiree is re-probed on a timer and comes back by itself the moment a
 *     fresh quote beats the bar, so this is a scheduling decision, never an
 *     operator's pair being switched off.
 *
 * Everything here is pure: the bot owns the clock, the config and the events.
 * The one caveat is impact: a gross gap measured at $20 overstates what the same
 * venues would quote at $100, so `costBpsAtCap` is the optimistic (cheapest)
 * case on purpose — retirement is a floor on hopelessness, not a forecast.
 */

/** Conservative defaults; every field is overridable from config. */
export const RETIRE_DEFAULTS = {
  // Enough independent ladders that one thin pool cannot decide for a pair.
  minSamples: 12,
  // And spread over time: twelve quotes in one burst say nothing about a pair.
  minSpanMs: 10 * 60_000,
  // Forgetting old evidence is what lets a retired pair be reconsidered.
  windowMs: 6 * 60 * 60_000,
  // Bound the memory a long-running bot spends on one pair.
  maxSamples: 400,
  // Never retire within a hair of the bar: a 3 bps measurement on a thin pool
  // must not decide the pair's fate.
  marginBps: 5,
};

/** Drop samples older than the window and keep only the newest `maxSamples`. */
export function trimEvidence(samples, now = Date.now(), {
  windowMs = RETIRE_DEFAULTS.windowMs,
  maxSamples = RETIRE_DEFAULTS.maxSamples,
} = {}) {
  const cutoff = Number(now) - Math.max(0, Number(windowMs) || 0);
  const fresh = (samples ?? []).filter((s) => Number.isFinite(Number(s?.grossBps))
    && (!Number.isFinite(Number(s?.at)) || Number(s.at) >= cutoff));
  return fresh.length > maxSamples ? fresh.slice(-maxSamples) : fresh;
}

/** Append one observation, trimmed. Returns a NEW array (callers may keep refs). */
export function addEvidence(samples, sample, opts = {}) {
  return trimEvidence([...(samples ?? []), sample], opts.now ?? Date.now(), opts);
}

/** The widest gross gap in the evidence — the pair's demonstrated ceiling. */
export function peakOf(samples) {
  let best = null;
  for (const s of samples ?? []) {
    if (!Number.isFinite(Number(s?.grossBps))) continue;
    if (!best || Number(s.grossBps) > Number(best.grossBps)) best = s;
  }
  return best;
}

/** `orca→pump` from a sample's venues. */
export function sampleRoute(sample) {
  if (!sample?.buy || !sample?.sell) return null;
  return `${sample.buy}→${sample.sell}`;
}

/**
 * Verdict for one pair from its evidence.
 *
 * @param {object} p
 * @param {Array<{at:number, grossBps:number, buy?:string, sell?:string}>} p.samples
 * @param {number} p.floorBps        the pair's own profit floor
 * @param {number} p.costBpsAtCap    buffer + fixed fee at the largest tradeable size
 * @param {number|null} [p.capUsd]   that size, for the human-readable reason
 * @param {number} [p.marginBps]     safety margin added to the bar
 * @returns {{
 *   retired: boolean, reason: string|null,
 *   peakGrossBps: number|null, peakRoute: string|null, peakAt: number|null,
 *   needGrossBps: number|null, floorBps: number|null, costBpsAtCap: number|null,
 *   capUsd: number|null, samples: number, spanMs: number,
 * }}
 */
export function retireVerdict({
  samples = [],
  floorBps = null,
  costBpsAtCap = null,
  capUsd = null,
  marginBps = RETIRE_DEFAULTS.marginBps,
  minSamples = RETIRE_DEFAULTS.minSamples,
  minSpanMs = RETIRE_DEFAULTS.minSpanMs,
  now = Date.now(),
} = {}) {
  const peak = peakOf(samples);
  const times = (samples ?? []).map((s) => Number(s?.at)).filter(Number.isFinite);
  const spanMs = times.length > 1 ? Math.max(...times) - Math.min(...times) : 0;
  // `Number(null)` is 0, which would turn a MISSING bar into "floor only" and
  // retire pairs on a number nobody computed. Absent stays absent.
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const floor = num(floorBps);
  const cost = num(costBpsAtCap);
  const need = Number.isFinite(floor) && Number.isFinite(cost)
    ? floor + cost + Math.max(0, Number(marginBps) || 0)
    : null;
  const base = {
    peakGrossBps: peak ? Number(Number(peak.grossBps).toFixed(2)) : null,
    peakRoute: sampleRoute(peak),
    peakAt: peak && Number.isFinite(Number(peak.at)) ? Number(peak.at) : null,
    needGrossBps: need == null ? null : Number(need.toFixed(2)),
    floorBps: Number.isFinite(floor) ? Number(floor.toFixed(2)) : null,
    costBpsAtCap: Number.isFinite(cost) ? Number(cost.toFixed(2)) : null,
    capUsd: Number(capUsd) > 0 ? Number(capUsd) : null,
    samples: (samples ?? []).length,
    spanMs,
  };
  // Evidence gate first: "not enough data" is not the same as "hopeless".
  if (base.peakGrossBps == null || base.needGrossBps == null) {
    return { retired: false, reason: null, ...base };
  }
  if (base.samples < Math.max(1, Number(minSamples) || 1) || spanMs < Math.max(0, Number(minSpanMs) || 0)) {
    return { retired: false, reason: null, ...base };
  }
  if (base.peakGrossBps >= base.needGrossBps) {
    return { retired: false, reason: null, ...base };
  }
  const at = base.capUsd != null ? ` at $${base.capUsd}` : '';
  const route = base.peakRoute ? ` on ${base.peakRoute}` : '';
  return {
    retired: true,
    reason: `best recorded gap ${base.peakGrossBps.toFixed(1)} bps${route} never reaches the `
      + `${base.needGrossBps.toFixed(1)} bps its ${base.floorBps.toFixed(1)} bps floor needs${at} `
      + `(${base.costBpsAtCap.toFixed(1)} bps of fixed cost + ${Number(marginBps) || 0} bps margin)`,
    ...base,
  };
}
