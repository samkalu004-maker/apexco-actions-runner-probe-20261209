/**
 * Fire-and-forget background task runner for the bot's scan loop.
 *
 * The DEX rotation is the only path that can make money, so the scan cycle
 * must never wait on a read-only surface that may be slow or blocked. The
 * cross-venue CEX sweep (7 venue calls, megabytes of ticker books), the
 * DexScreener pool discovery, CoinGecko, and the open-API price feed are all
 * read-only — they feed the dashboard and the rotation's priority ordering,
 * but they never spend the Jupiter quote budget and never authorise a trade. Awaiting them inside the 10s cycle meant a slow or
 * rate-limited provider could stretch a tick into a minute and starve the DEX
 * rotation. So they now run as background tasks: the cycle kicks them off and
 * moves on.
 *
 * Each named task has a single-flight guard (`_inFlight`) so a slow sweep
 * cannot stack behind itself. Failures are routed to the provided onerror
 * callback (which emits events and/or updates health) so a background task
 * failure is still visible — just not on the critical path.
 */
export function installBackgroundRunner(bot) {
  const inFlight = new Map(); // name -> true while running

  bot._background = function (name, task, onerror) {
    if (inFlight.get(name)) return; // single-flight: skip if already running
    inFlight.set(name, true);
    // Fire and forget. Catch so an unhandled rejection never kills the bot.
    task()
      .then(() => { inFlight.delete(name); })
      .catch((e) => {
        inFlight.delete(name);
        if (onerror) onerror(e);
      });
  };
}
