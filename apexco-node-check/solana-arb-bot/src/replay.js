/**
 * Offline gate replay.
 *
 * WHY THIS EXISTS
 * The snipe gate refuses most auto trades, and a refusal that only appears in a
 * live log is almost impossible to argue with: was the edge absent, was the size
 * too small for its own fees, or did the quote age out between scan and fire?
 * This module answers that from RECORDED scans — no RPC, no Jupiter, no money.
 *
 * The bot appends one JSON line per priced round trip (`RECORD_SCANS`, see
 * config.scanRecordFile). Each line carries the two legs' raw amounts, the
 * notional it was quoted at, and the SOL price at the time. Replaying a line
 * means running it through the SAME `evaluateSpread` and the SAME `_snipeGate`
 * the executor uses, with the costs recomputed for the current fee settings —
 * so the harness can also answer "would this have fired at $50?" or "would it
 * fire if the token account already existed?".
 *
 * Nothing here mutates the ledger or the market: `replaySample` restores every
 * config value it touches, and `summarizeReplay` is pure.
 */

/** Median of a numeric list (null when empty). */
export function median(values) {
  const xs = (values ?? []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/**
 * Group identical refusal reasons.
 *
 * The gate's messages carry the measured number ("fresh net -44.2 bps is under
 * the 25.0 bps auto floor"), which is exactly what a human wants to read but
 * useless as a histogram key. Numbers are folded to `#` so the COUNTS line up
 * and the message text survives for display.
 */
export function reasonKey(text) {
  return String(text ?? '')
    .replace(/-?\d+(?:\.\d+)?/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse a recorded scan file (JSON Lines). Malformed lines are counted, never
 * thrown: a recorder that crashed mid-line must not make the whole history
 * unreadable.
 *
 * @param {string} text
 * @param {{last?: number, pair?: string|string[]}} opts  keep only the tail / one pair
 */
export function parseSamples(text, { last = 0, pair = null } = {}) {
  const wanted = pair ? new Set((Array.isArray(pair) ? pair : [pair]).map((p) => String(p).toUpperCase())) : null;
  const samples = [];
  let skipped = 0;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    let s;
    try { s = JSON.parse(t); } catch { skipped++; continue; }
    // "Usable" means re-judgeable: both legs AND the notional they were priced
    // at. Without the size the fixed fees have no bps denominator, so the line
    // cannot answer the only question the harness asks.
    if (!s?.pair || !s.legA?.inAmount || !s.legA?.outAmount || !s.legB?.outAmount
      || !(Number(s.notionalUsd) > 0)) { skipped++; continue; }
    if (wanted && !wanted.has(String(s.pair).toUpperCase())) continue;
    samples.push(s);
  }
  const tail = Number(last) > 0 && samples.length > Number(last) ? samples.slice(-Number(last)) : samples;
  return { samples: tail, skipped, total: samples.length };
}

/**
 * Re-judge ONE recorded sample through the production cost model and gate.
 *
 * @param {import('./bot.js').Bot} bot  a Bot whose scanner/gate are untouched
 * @param {object} sample               a parsed record
 * @param {{sizeUsd?: number, needsAta?: boolean|null, solPriceUsd?: number}} opts
 *   overrides for the "what if" questions (size, rent, price)
 */
export function replaySample(bot, sample, { sizeUsd = null, needsAta = null, solPriceUsd = null } = {}) {
  const pair = bot.getPair(sample.pair) ?? {
    id: sample.pair,
    base: String(sample.pair).split('/')[0],
    quote: String(sample.pair).split('/')[1] ?? 'SOL',
    minProfitBps: bot.config.minProfitBps,
    minProfitUsd: bot.config.minProfitUsd,
  };
  const notional = Number(sizeUsd) > 0 ? Number(sizeUsd) : Number(sample.notionalUsd);
  const savedNotional = bot.config.tradeAmountUsd;
  const savedPx = bot.config.solPriceUsd;
  const savedPair = bot.scanner._currentPair;
  let ev;
  try {
    bot.config.tradeAmountUsd = notional;
    if (Number(solPriceUsd) > 0) bot.config.solPriceUsd = Number(solPriceUsd);
    else if (Number(sample.solPriceUsd) > 0) bot.config.solPriceUsd = Number(sample.solPriceUsd);
    bot.scanner._currentPair = pair;
    ev = bot.scanner.evaluateSpread(
      { legA: sample.legA, legB: sample.legB },
      { needsAta: needsAta ?? sample.needsAta ?? null },
    );
  } finally {
    bot.config.tradeAmountUsd = savedNotional;
    bot.config.solPriceUsd = savedPx;
    bot.scanner._currentPair = savedPair;
  }
  // Decay reference, re-based onto the COSTS THIS REPLAY CHARGED.
  //
  // Live, the gate compares the scan's net with the executor's fresh net — and
  // because neither size, SOL price nor rent state changed between those two
  // moments, the difference it sees is really the GROSS edge moving. A replay
  // changes those inputs on purpose: asking "would $50 have fired?" lowers the
  // fixed cost, and "what if the token account must be created?" raises it. Fed
  // the raw recorded net, the gate would call that a decayed edge and report
  // "decayed 380 bps since the scan" for a question about account rent — the
  // wrong blocker, which is exactly what this harness exists to prevent.
  //
  // So the recorded net is shifted by the cost delta before it becomes the
  // reference (`net = gross − cost`): what survives is the recorded gross edge
  // against the re-judged gross edge, which is 0 for an untouched quote and only
  // nonzero when the sample's own numbers disagree (an edited or corrupt line).
  const recordedNet = Number(sample.netBps);
  const recordedCost = Number(sample.costBps);
  const decayRef = Number.isFinite(recordedNet) && Number.isFinite(recordedCost)
    ? recordedNet - (ev.costBps - recordedCost)
    : null;
  // The gate is called exactly as the executor calls it (floor from the pair's
  // own settings/adaptive memory), just with a reference on this cost basis.
  const gate = bot._snipeGate({ pair, ev, scannedNet: decayRef, floor: null });
  return {
    pair: sample.pair,
    at: sample.at ?? null,
    buy: sample.buy ?? null,
    sell: sample.sell ?? null,
    notionalUsd: notional,
    // The price the costs were actually re-priced at (not the bot's default):
    // `evaluateSpread` resolved it from the override, the record, or config.
    solPriceUsd: ev.solPriceUsd,
    scannedNetBps: Number.isFinite(recordedNet) ? recordedNet : null,
    scannedCostBps: Number.isFinite(recordedCost) ? recordedCost : null,
    // The number the decay check was measured against (null = not assessable).
    decayReferenceBps: Number.isFinite(decayRef) ? Number(decayRef.toFixed(2)) : null,
    ev,
    gate,
  };
}

/** `+12.3` / `—` for a value that may be absent. */
function fmtBps(v) {
  return Number.isFinite(v) ? (v > 0 ? `+${v.toFixed(1)}` : v.toFixed(1)) : '—';
}

/**
 * Per-pair verdicts, dominant reasons and a one-line "what would unblock it".
 *
 * `hint` is deliberately concrete: it names the missing bps on the best route,
 * or says the size is the problem, because "blocked" without a number is what
 * made the live log unreadable in the first place.
 */
export function summarizeReplay(results) {
  const byPair = new Map();
  for (const r of results) {
    const row = byPair.get(r.pair) ?? {
      pair: r.pair, n: 0, pass: 0, nets: [], reasons: new Map(), best: null, routes: new Map(),
      peakGrossBps: null, peakGrossRoute: null,
    };
    row.n++;
    if (r.gate.ok) row.pass++;
    row.nets.push(r.ev.netBps);
    // The widest GROSS gap this pair ever recorded is the ceiling on what any
    // size could have made: a pair whose peak gross sits under its own cost can
    // never trade, whatever the size or the fee settings.
    if (Number.isFinite(r.ev.grossBps) && (row.peakGrossBps == null || r.ev.grossBps > row.peakGrossBps)) {
      row.peakGrossBps = Number(r.ev.grossBps.toFixed(2));
      row.peakGrossRoute = `${r.buy ?? '?'}→${r.sell ?? '?'}`;
    }
    if (!r.gate.ok) {
      for (const why of r.gate.reasons) {
        const k = reasonKey(why);
        // Count by the folded key, but keep the FIRST raw message: the numbers
        // in it are the diagnosis ("-55.0 bps under the 40.0 bps floor"), so a
        // report that printed only the key would hide the only useful part.
        const seen = row.reasons.get(k);
        row.reasons.set(k, seen ? { ...seen, count: seen.count + 1 } : { count: 1, example: String(why) });
      }
    }
    const route = `${r.buy ?? '?'}→${r.sell ?? '?'}`;
    row.routes.set(route, (row.routes.get(route) ?? 0) + 1);
    if (!row.best || r.ev.netBps > row.best.netBps) {
      row.best = {
        netBps: Number(r.ev.netBps.toFixed(2)),
        grossBps: Number.isFinite(r.ev.grossBps) ? Number(r.ev.grossBps.toFixed(2)) : null,
        costBps: Number(r.ev.costBps.toFixed(2)),
        floorBps: Number.isFinite(r.gate.floor) ? Number(r.gate.floor.toFixed(2)) : null,
        // Gross this size must quote before the floor is even reachable — the
        // number to compare against `peakGrossBps` when asking "is it hopeless?".
        needsGrossBps: Number.isFinite(r.gate.floor) && Number.isFinite(r.ev.costBps)
          ? Number((Number(r.gate.floor) + r.ev.costBps).toFixed(2))
          : null,
        route,
        notionalUsd: r.notionalUsd,
        needsAta: Boolean(r.ev.needsAta),
      };
    }
    byPair.set(r.pair, row);
  }

  const rows = [...byPair.values()].map((row) => {
    const reasons = [...row.reasons.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .map(([reason, { count, example }]) => ({ reason, count, example }));
    const dominant = reasons[0]?.reason ?? null;
    let hint = null;
    if (row.pass === 0 && row.best) {
      const b = row.best;
      const size = `$${b.notionalUsd}`;
      // Two different diseases, and a size sweep tells them apart: an edge that
      // is negative AFTER costs cannot be rescued by size (only a wider gap
      // can), while a positive edge under the floor is often just too small to
      // absorb its fixed fees. Reporting both as "blocked" is what made the live
      // log useless.
      if (b.netBps <= 0 && b.grossBps > 0) {
        // A POSITIVE gap that still loses money is a size problem, not a market
        // problem: the venues do differ, the fixed cost just eats it. Saying
        // "underwater" here would send the operator looking for a gap that is
        // already there.
        hint = `positive gap, too small: best route grosses ${fmtBps(b.grossBps)} bps but pays ${b.costBps.toFixed(1)} bps of cost at ${size}`
          + (b.needsGrossBps != null ? ` — it needs ${b.needsGrossBps.toFixed(1)} bps gross at this size, so more size (cheaper fixed cost) or a wider gap` : '');
      } else if (b.netBps <= 0) {
        hint = `underwater at ${size}: best route grosses ${fmtBps(b.grossBps)} bps and pays ${b.costBps.toFixed(1)} bps of cost — no size fixes a negative edge, this pair needs a wider venue gap`;
      } else if (dominant && /auto floor/.test(dominant)) {
        const need = b.floorBps ?? null;
        const short = need != null ? ` (${(need - b.netBps).toFixed(1)} bps short of the ${need.toFixed(1)} bps floor)` : '';
        hint = `best route nets ${b.netBps.toFixed(1)} bps at ${size}${short} — cost is already down to ${b.costBps.toFixed(1)} bps, so this needs a wider venue gap`;
      } else if (dominant && /profit/.test(dominant)) {
        hint = `profitable in bps but too small in dollars at ${size} — larger size or a bigger edge`;
      } else if (dominant && /decayed/.test(dominant)) {
        // With the reference re-based onto this replay's costs, a decay refusal
        // can no longer mean "the market moved" (there is only one quote here).
        // It means the LINE disagrees with its own legs: recorded under other
        // fees/price, or hand-edited. Its scan rating is the untrustworthy part.
        hint = 'the line does not reproduce its own net from its legs — recorded under different fees/price, or edited; trust the legs and this replay, not the recorded rating';
      } else if (dominant) {
        hint = dominant;
      }
      if (b.needsAta) hint = `${hint ?? ''} (a first trade here also pays token-account rent)`.trim();
    }
    return {
      pair: row.pair,
      samples: row.n,
      passed: row.pass,
      passRate: row.n ? row.pass / row.n : null,
      medianNetBps: median(row.nets),
      peakGrossBps: row.peakGrossBps,
      peakGrossRoute: row.peakGrossRoute,
      best: row.best,
      routes: [...row.routes.entries()].sort((a, b) => b[1] - a[1]).map(([route, count]) => ({ route, count })),
      reasons,
      hint,
    };
  });
  rows.sort((a, b) => a.passed - b.passed || (b.medianNetBps ?? -1e9) - (a.medianNetBps ?? -1e9));
  return {
    pairs: rows,
    totals: {
      samples: results.length,
      passed: results.filter((r) => r.gate.ok).length,
      pairs: rows.length,
    },
  };
}
