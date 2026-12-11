import readline from 'node:readline/promises';
import { fmt } from './utils.js';
import { edgeInQuote, fmtQuote, quoteAsset } from './units.js';

/**
 * Interactive CLI: choose pairs, set amounts, scan, and place trades.
 *
 * LIVE MAINNET ONLY: a trade needs a configured wallet and confirmed
 * confirmation; there is no dry-run/rehearsal mode — scanning and sizing are
 * how you inspect the bot without signing anything.
 */
export async function runCli({ bot, config }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const walletAddr = config.keypair ? config.keypair.publicKey.toBase58() : null;

  const say = (s = '') => console.log(s);
  // Rows report the edge as an amount of the pair's own quote asset (SOL for
  // X/SOL pairs), the same unit the dashboard and Telegram use.
  const oppLine = (o, i) => {
    const quote = o.quote ?? quoteAsset(o.pair);
    const sizeUsd = o.sizeUsd ?? bot.pairAmounts.get(o.pair) ?? config.tradeAmountUsd;
    const amount = o.profAmount ?? edgeInQuote(o.netBps, sizeUsd, quote, bot.solPriceUsd());
    return `[${i}] ${o.pair.padEnd(10)} ${String(o.buyVenue).padEnd(9)}→ ${String(o.sellVenue).padEnd(9)} ` +
      `net ${fmtQuote(amount, quote, { sign: o.netBps > 0 }).padStart(14)}` +
      (o.meetsThreshold ? '  ✓' : '');
  };

  const menu = () => say(
    `\n=== ${config.botName} — Solana arb scanner ===` +
    `\n wallet: ${walletAddr ?? 'not set (scan-only mode)'}` +
    `\n 1) List pairs / toggle / set amount` +
    `\n 2) Scan now` +
    `\n 3) Show latest opportunities` +
    `\n 4) Trade an opportunity (two-leg, live if wallet set)` +
    `\n 5) Toggle auto-trade` +
    `\n 6) Start / stop scan loop` +
    `\n 7) Stats` +
    `\n q) Quit`);

  for (;;) {
    menu();
    const answer = (await rl.question('> ')).trim();
    try {
      if (answer === '1') {
        bot.config.pairs.forEach((p, i) =>
          say(`  [${i}] ${p.id.padEnd(11)} amount $${String(bot.pairAmounts.get(p.id)).padEnd(6)} ${bot.enabledPairs.has(p.id) ? '[ON ]' : '[off]'}`));
        say('  toggle <idx>   — enable/disable a pair');
        say('  amount <idx> <usd> — set trade size');
        const sub = (await rl.question('  command (empty to go back): ')).trim();
        const m = sub.match(/^(toggle|amount)\s+(\d+)(?:\s+(\d+(?:\.\d+)?))?$/);
        if (m) {
          const pair = bot.config.pairs[Number(m[2])];
          if (!pair) say('  no such pair');
          else if (m[1] === 'toggle') { bot.setPairEnabled(pair.id, !bot.enabledPairs.has(pair.id)); say(`  ${pair.id} ${bot.enabledPairs.has(pair.id) ? 'enabled' : 'disabled'}`); }
          else { bot.setPairAmount(pair.id, Number(m[3])); say(`  ${pair.id} amount → $${m[3]}`); }
        }
      } else if (answer === '2') {
        say('  scanning…');
        const opps = await bot.scanOnce();
        if (!opps) say('  scan already in progress');
        else if (!opps.length) say('  no quotable routes this cycle');
        else opps.slice(0, 10).forEach((o, i) => say('  ' + oppLine(o, i)));
      } else if (answer === '3') {
        const opps = bot.opportunities ?? [];
        if (!opps.length) say('  (none yet — run a scan)');
        else opps.slice(0, 10).forEach((o, i) => say('  ' + oppLine(o, i)));
      } else if (answer === '4') {
        const opps = bot.opportunities ?? [];
        if (!opps.length) { say('  scan first.'); continue; }
        opps.slice(0, 10).forEach((o, i) => say('  ' + oppLine(o, i)));
        const idx = Number((await rl.question('  index to trade (empty = cancel): ')).trim());
        const op = opps[idx];
        if (!op) { say('  cancelled.'); continue; }
        {
          const quote = op.quote ?? quoteAsset(op.pair);
          const sizeUsd = op.sizeUsd ?? bot.pairAmounts.get(op.pair) ?? config.tradeAmountUsd;
          const amount = op.profAmount ?? edgeInQuote(op.netBps, sizeUsd, quote, bot.solPriceUsd());
          say(`  Pair ${op.pair} · ${op.buyVenue} → ${op.sellVenue} · expected net ${fmtQuote(amount, quote, { sign: true })} on ${fmtQuote(sizeUsd / (quote === 'SOL' ? bot.solPriceUsd() : 1), quote)}`);
        }
        say('  ⚠️  This sends REAL transactions to Solana mainnet if a wallet is configured.');
        const yes = (await rl.question('  type YES to confirm: ')).trim() === 'YES';
        if (!yes) { say('  cancelled.'); continue; }
        const rec = await bot.executeOpportunity(op, { auto: false });
        say(`  done: ${rec.status} ${(rec.signatures ?? []).join(', ')}`);
      } else if (answer === '5') {
        bot.setAutoTrade(!bot.autoTrade);
        say(`  auto-trade ${bot.autoTrade ? 'ON — will execute trades without asking' : 'OFF'}`);
      } else if (answer === '6') {
        if (bot.running) { bot.stop(); say('  loop stopped.'); }
        else { bot.start(); say(`  loop running every ${(config.scanIntervalMs / 1000).toFixed(1)}s.`); }
      } else if (answer === '7') {
        const s = bot.stats;
        say(`  scans ${s.scans} · api calls ${s.apiCalls} · opps≥thr ${s.opportunitiesSeen} · trades ${s.tradesSucceeded}/${s.tradesAttempted} · est P/L $${fmt(s.totalProfitUsd, 2)}`);
      } else if (answer === 'q') {
        break;
      }
    } catch (err) {
      say(`  error: ${String(err.message || err)}`);
    }
  }
  rl.close();
}
