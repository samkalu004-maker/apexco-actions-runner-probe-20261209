/**
 * Telegram notifier — zero-dependency, best-effort by design.
 *
 * Wiring: talk to @BotFather → /newbot → copy the token; then send your bot
 * any message (or use @userinfobot / web.telegram.org chat id) and set both in
 * .env as TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID. Restart — a ✅ startup
 * message confirms the pipe works (or POST /api/telegram/test).
 *
 * Never throws into the trading path: queue + swallow + rate-limit retry.
 *
 * Every number in these reports is an AMOUNT in the pair's own quote asset
 * (SOL for `X/SOL` pairs, USDT otherwise) — never basis points. See units.js
 * for the conversion; the templates only format what the bot hands them.
 */
import { quoteDecimals } from './units.js';

export const TELEGRAM_ACTION_KEYBOARD = {
  keyboard: [[{ text: '/buy' }, { text: '/sell' }], [{ text: '/status' }, { text: '/pairs' }, { text: '/help' }]],
  resize_keyboard: true,
  is_persistent: true,
};

export class TelegramNotifier {
  constructor({ token = '', chatId = '', enabled } = {}) {
    this.token = token;
    this.chatId = chatId;
    this.enabled = enabled ?? Boolean(token && chatId);
    this.queue = [];
    this.sending = false;
    this.drainPromise = null;
    this.lastOkAt = 0;
    this.lastError = null;
    this.sent = 0;
    this.failed = 0;
  }

  get configured() { return Boolean(this.token && this.chatId); }

  /**
   * General Telegram messages are deliberately blocked. APEXCO is configured
   * for health-only notifications; signals, trade outcomes, wallet data and
   * command replies must never leave this process through Telegram.
   */
  send(_html, _opts = {}) { return false; }

  /** Queue only allowlisted, read-only market messages. */
  sendMarket(html) {
    if (!this.enabled || !this.configured || typeof html !== 'string') return false;
    const allowed = html.startsWith('<b>🔁 DEX SIGNAL — ')
      || html.startsWith('<b>💱 CROSS-VENUE EDGE — ');
    if (!allowed || !html.endsWith('<i>SIGNAL ONLY — no orders placed.</i>')) return false;
    if (this.queue.length > 30) this.queue.shift();
    this.queue.push({ text: html, disableNotification: true, replyMarkup: null });
    this._drain().catch(() => {});
    return true;
  }

  /** Queue an operational-health-only message. No custom markup is accepted. */
  sendHealth(html) {
    if (!this.enabled || !this.configured) return false;
    if (this.queue.length > 30) this.queue.shift();
    this.queue.push({ text: html, disableNotification: true, replyMarkup: null });
    this._drain().catch(() => {});
    return true;
  }

  _drain() {
    // Share the in-flight drain promise so callers that need delivery
    // confirmation can await the actual Telegram HTTP request, not just
    // observe that another drain has already started.
    if (this.drainPromise) return this.drainPromise;
    this.sending = true;
    this.drainPromise = (async () => {
      try {
        for (;;) {
          const item = this.queue.shift();
          if (!item) break;
          await this._post(item);
        }
      } finally {
        this.sending = false;
        this.drainPromise = null;
        // A message may have been queued while the previous drain was
        // finishing. Start another pass without leaving it stranded.
        if (this.queue.length) this._drain().catch(() => {});
      }
    })();
    return this.drainPromise;
  }

  async _post(item, attempt = 0) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: item.text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          disable_notification: item.disableNotification,
          ...(item.replyMarkup ? { reply_markup: item.replyMarkup } : {}),
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (res.status === 429 && attempt < 2) {
        const j = await res.json().catch(() => ({}));
        const wait = Math.min(((j.parameters?.retry_after ?? 2) + 0.5) * 1000, 8000);
        await new Promise((r) => setTimeout(r, wait));
        return this._post(item, attempt + 1);
      }
      if (!res.ok) {
        this.failed++;
        this.lastError = `HTTP ${res.status}: ${(await res.text()).slice(0, 120)}`;
        return;
      }
      this.sent++;
      this.lastOkAt = Date.now();
      this.lastError = null;
    } catch (e) {
      this.failed++;
      this.lastError = String(e.message || e).slice(0, 160);
    }
  }
}

/**
 * Inbound command receiver: getUpdates long-poll → chat-locked text commands.
 *
 * Only accepts updates from the configured chat id (anyone else is ignored),
 * dedupes by update_id, and collapses every trailing text onto the first
 * slash word so "/buy SOL/USDC now" works like "/buy".
 *
 * Commands (TELEGRAM_COMMANDS=1 in .env arms this):
 *   /buy [force] — execute the best ready pair (best DEX, else best CEX)
 *   /sell        — stop the trading loop
 *   /status      — bot, bankroll, command state
 *   /pairs       — every pair ranked with $50/$100 projections
 *   /help        — command menu
 */
export class TelegramCommands {
  constructor({ notifier, chatId, onCommand, pollMs = 1000 }) {
    this.notifier = notifier;
    this.chatId = String(chatId || '');
    this.onCommand = onCommand;
    this.pollMs = pollMs;
    this.running = false;
    this.lastUpdateId = 0;
    this.pollCount = 0;
    this.lastError = null;
    this.lastCommandAt = 0;
    // getUpdates is exclusive per bot token: a second process long-polling the
    // same token is answered with HTTP 409 on every request. Track it so the
    // status can say who is serving commands, and back off instead of hammering.
    this.conflict = false;
    this.warnedConflict = false;
    this.backoffMs = 3000;
  }

  get configured() { return Boolean(this.notifier?.configured && this.chatId); }

  start() {
    if (this.running || !this.configured) return false;
    this.running = true;
    this._loop().catch(() => { this.running = false; });
    return true;
  }

  stop() { this.running = false; }

  async _loop() {
    while (this.running) {
      let waitMs = 3000;
      try {
        const params = new URLSearchParams({ timeout: '25', limit: '5', allowed_updates: JSON.stringify(['message']) });
        if (this.lastUpdateId) params.set('offset', String(this.lastUpdateId + 1));
        const res = await fetch(`https://api.telegram.org/bot${this.notifier.token}/getUpdates?${params}`, {
          signal: AbortSignal.timeout(30_000),
        });
        const j = await res.json().catch(() => null);
        if (!res.ok || !j?.ok) throw new Error(`HTTP ${res.status}${j?.description ? `: ${j.description}` : ''}`);
        this.pollCount++;
        this.lastError = null;
        this.conflict = false;
        this.backoffMs = 3000;
        for (const u of j.result ?? []) {
          this.lastUpdateId = Math.max(this.lastUpdateId, u.update_id);
          const msg = u.message;
          if (!msg || !msg.text) continue;
          if (String(msg.chat?.id) !== this.chatId) continue; // other chats are ignored
          const cmd = msg.text.trim().split(/\s+/)[0].split('@')[0].toLowerCase();
          if (!cmd.startsWith('/')) continue;
          this.lastCommandAt = Date.now();
          try { await this.onCommand?.(cmd, msg.text.trim()); }
          catch (e) { this.lastError = String(e.message || e).slice(0, 160); }
        }
      } catch (e) {
        this.lastError = String(e.message || e).slice(0, 160);
        // 409 = another process already long-polls this bot token (the local
        // instance and the deployed one both do). Exactly one can win, and the
        // loser was re-writing the same error into the status while hitting the
        // API every 3s. Warn once, then back off up to a minute — but keep
        // trying, so this instance takes the commands over by itself when the
        // other process stops.
        if (this.isConflict(this.lastError)) {
          this.conflict = true;
          waitMs = this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
          if (!this.warnedConflict) {
            this.warnedConflict = true;
            this.notifier?.send?.(tgMessage.commandsConflict({ pollMs: waitMs }));
          }
        }
        await new Promise((r) => setTimeout(r, waitMs)); // backoff before re-polling
      }
    }
  }

  /** HTTP 409 / "terminated by other getUpdates request" = another poller holds the token. */
  isConflict(err) {
    return /\b409\b/.test(String(err)) || /terminated by other getUpdates/i.test(String(err));
  }
}

/* ---------- Message templates (HTML) ---------- */

export const tgMessage = {
  started: (bot) => `<b>🤖 APEXCO BOT STARTED</b>\n🩺 health: <b>${esc(bot.health ?? 'CHECKING')}</b> · uptime ${esc(bot.uptime ?? '—')}\n🔎 scanner: <b>${esc(bot.scanner ?? 'STARTING')}</b>\nwallet: <code>${esc(bot.wallet)}</code>\nDEX: <b>${esc(bot.dex ?? 'Jupiter')}</b> · CEX: <b>${esc(bot.cex ?? 'Binance')}</b>\n\n<b>TRACKED PAIRS (${bot.pairCount ?? 0})</b>\n${bot.pairs || 'none enabled'}\n\nauto-trade: <b>${bot.autoTrade ? 'ON' : 'OFF — SAFE SCAN MODE'}</b>\ncommands: <b>${bot.commandsOn ? 'ON — /buy /sell /status /pairs /help' : 'OFF — TELEGRAM_COMMANDS=0'}</b>\nmemory: ${bot.memoryTrades} trades learned`,

  signal: (s) =>
    `<b>🎯 SNIPE SIGNAL — ${esc(s.pair)}</b>\n` +
    `route: <b>${esc(s.buyVenue)} → ${esc(s.sellVenue)}</b>\n` +
    `net: <b>${esc(s.profitText ?? '—')}</b>${s.floorText ? ` (floor ${esc(s.floorText)})` : ''} · size ${fmtAmount(s.sizeQuote, s.quote)}\n` +
    profitProjection(s) +
    `executing${s.source === 'manual' ? ' (manual)' : ' (auto)'}…`,  /** One line per ready-to-execute opportunity (threshold met). USD first. */
  readyLine: (r) =>
    `• <b>${esc(r.pair)}</b> ${esc(r.route)} — <b>${usd(r.profitUsd) ?? esc(r.profitText ?? '—')}</b>` +
    (usd(r.profitUsd) && r.profitText ? ` (${esc(r.profitText)})` : '') +
    ` @ ${fmtAmount(r.sizeQuote, r.quote)}` +
    // One compact segment: the digest lists up to eight pairs, so the full
    // buy/sell plan lives in the per-pair signal — this states the quantity
    // that earns the dollar so the line still reads as an order.
    (r.plan?.qty ? ` · $1 → <b>${fmtQty(r.plan.qty)} ${esc(String(r.plan.base ?? '').toUpperCase())}</b>` : '') +
    (r.plan?.targetWalletNeed ? `\n  fund for $1 net: <b>${esc(r.plan.targetWalletNeed)}</b>` : '') +
    (r.plan?.targetWithinCap === false ? ` · exceeds current ${usd(r.plan.targetCapUsd)} trade cap` : '') +
    (r.walletNeed ? `\n  wallet required: <b>${esc(r.walletNeed)}</b>` : '') +
    (r.walletBalance ? ` · balance ${esc(r.walletBalance)}` : ''),

  /**
   * A cross-venue (CEX↔CEX) row that clears both its bps and dollar floors.
   *
   * Pushed the moment the sweep finds one rather than waiting for a digest: the
   * matrix usually shows nothing at all (retail taker fees are roughly twice the
   * widest majors' spread), so an edge is a short-lived event, and by the next
   * digest the books have moved. It states outright that this bot places no
   * orders on this table, so the push can never be read as a fill.
   */
  cexArbSignal: (t) => {
    const sizeUsd = Number(t.sizeUsd);
    const netBps = Number(t.netBps);
    const netUsd = t.netUsd == null ? NaN : Number(t.netUsd);
    const grossBps = Number(t.grossBps);
    const feeBps = Number(t.feeBps);
    return `<b>💱 CROSS-VENUE EDGE — ${esc(t.pair)}</b>\n`
      + `buy <b>${esc(t.buyVenue)}</b> @ ${fmtPx(t.buyAsk)} → sell <b>${esc(t.sellVenue)}</b> @ ${fmtPx(t.sellBid)}\n`
      + `net: <b>${Number.isFinite(netBps) ? `+${netBps.toFixed(1)} bps` : '—'}</b>`
      + (Number.isFinite(netUsd) ? ` (${usd(netUsd, 3)})` : '')
      + (Number.isFinite(sizeUsd) && sizeUsd > 0 ? ` at ${usd(sizeUsd, 0)}` : '') + '\n'
      + `gross ${Number.isFinite(grossBps) ? grossBps.toFixed(1) : '—'} − ${Number.isFinite(feeBps) ? feeBps.toFixed(1) : '—'} bps fees`
      + `\n`
      + '\n<i>SIGNAL ONLY — no orders placed.</i>';
  },

  /** Price-first scan report. Values are actual quoted prices and net estimates, not guaranteed fills. */
  marketSnapshot: (r) => {
    const rows = (r.marketRows ?? []).slice(0, 8);
    if (!rows.length) return '<b>📡 PRICE CHECK</b>\nNo fresh CEX↔DEX comparison available yet. Waiting for quotes.\n';
    return '<b>📡 CEX ↔ DEX PRICE CHECK</b>\n' + rows.map((x) =>
      '• <b>' + esc(x.pair) + '</b> ' + esc(x.route) + '\n'
      + '  buy ' + esc(x.buyVenue) + ' @ ' + esc(x.buyPrice ?? '—') + ' · sell ' + esc(x.sellVenue) + ' @ ' + esc(x.sellPrice ?? '—') + '\n'
      + '  size ' + esc(x.size ?? '—') + ' · net est. <b>' + esc(x.profit ?? '—') + '</b>\n'
      + '  wallet needed ' + esc(x.walletNeed ?? 'check wallet') + (x.walletBalance ? ' · balance ' + esc(x.walletBalance) : '') + '\n'
      + '  ' + (x.ready ? '🟢 clears profit/risk floor' : '⚪ below floor / not executable')
    ).join('\n') + '\n<i>Prices are quote snapshots; slippage, fees, inventory and balance are rechecked before any order.</i>\n';
  },

  /** Digest of every pair currently ready to trade. */
  readyPairs: (r) =>
    `<b>🟢 OPPORTUNITIES ABOVE FLOOR — SIGNAL ONLY (${r.items.length})</b>\n` +
    r.items.map((x) => tgMessage.readyLine(x)).join('\n') + '\n' +
    tgMessage.marketSnapshot(r) +
    profitProjection(r.best) +
    (r.cexNote ? `🌐 CEX: ${esc(r.cexNote)}\n` : '') +
    // The venue-to-venue table is a different trade from DEX↔CEX, so it gets its
    // own line — including when its best row is under the floor, which is the
    // usual state: retail taker fees are about twice the widest major spread.
    (r.matrixNote ? `📊 Cross-venue: ${esc(r.matrixNote)}\n` : '') +
    `use <b>/buy</b> for a preview · <b>/sell</b> to stop the scanner (no assets sold)`,

  /** Nothing clears thresholds right now — also the periodic liveness report. */
  noPairs: (r) =>
    `<b>⚪ No profitable pairs right now</b>\n` +
    `best: ${r.best ? `${esc(r.best.pair)} ${esc(r.best.profitText ?? '—')} (floor ${esc(r.best.floorText ?? '—')})` : 'no quotable routes'}\n` +
    (r.scan ? `${esc(r.scan)}\n` : '') +
    tgMessage.marketSnapshot(r) +
    (r.cexNote ? `🌐 CEX: ${esc(r.cexNote)}\n` : '') +
    (r.matrixNote ? `📊 Cross-venue: ${esc(r.matrixNote)}\n` : '') +
    `use <b>/buy</b> for a preview · <b>/sell</b> stops the scanner (no assets sold)`,

  /** /buy accepted — which pair is being executed. USD first. */
  buyAck: (b) =>
    `<b>🛒 BUY — executing ${esc(b.label)}</b>\n` +
    (b.profitText || b.profitUsd != null
      ? `edge: <b>${usd(b.profitUsd) ?? esc(b.profitText)}</b>` +
        (usd(b.profitUsd) && b.profitText ? ` (${esc(b.profitText)})` : '') + '\n'
      : '') +
    `size: <b>$${Number(b.sizeUsd ?? 0).toFixed(2)}</b> (${fmtAmount(b.sizeQuote, b.quote)})` +
    ` · I'll report the fill here` + (b.plan ? '\n' : '') + qtyPlan(b.plan),

  /** /sell accepted — trading ended. */
  sellAck: () =>
    `<b>⛔ SELL / STOP — scanner halted</b>\n` +
    `No assets were sold. Existing wallet positions remain unchanged.\n` +
    `Use /start to resume scanning.`,

  buyPreview: (b) =>
    '<b>🛒 BUY PREVIEW — NOT EXECUTED</b>\n'
    + '<b>' + esc(b.pair) + '</b> · ' + esc(b.route) + '\n'
    + 'buy @ ' + esc(b.buyPrice ?? '—') + ' · sell @ ' + esc(b.sellPrice ?? '—') + '\n'
    + 'trade size: <b>' + esc(b.size ?? '—') + '</b>\n'
    + 'estimated net profit: <b>' + esc(b.profit ?? '—') + '</b>\n'
    + 'wallet required: <b>' + esc(b.walletNeed ?? 'unknown — refresh wallet') + '</b>'
    + (b.walletBalance ? '\nwallet balance: ' + esc(b.walletBalance) : '')
    + '\n<i>Execution remains locked. This is a quote preview only.</i>',

  /** /buy with nothing tradable. */
  buyNone: () =>
    `<b>🛒 BUY — nothing ready</b>\n` +
    `no opportunity is above its floor right now\n` +
    `send <b>/pairs</b> to see the closest ones, then /buy for a preview`,

  help: () =>
    `<b>🤖 APEXCO Commands</b>\n` +
    `<b>/buy</b> — preview the best route, required wallet and estimated net profit (no order is sent)\n` +
    `<b>/sell</b> — stop the scanner (does not sell assets)\n` +
    `<b>/status</b> — bot, bankroll &amp; command state\n` +
    `<b>/pairs</b> — all pairs ranked with $50/$100 projections\n` +
    `<b>/help</b> — this menu\n` +
    `<b>/start</b> — resume scanning after /sell`,

  status: (s) =>
    `<b>📊 STATUS</b>\n` +
    `loop: <b>${s.running ? 'running' : 'stopped'}</b> · auto-trade: <b>${s.autoTrade ? 'ON' : 'OFF'}</b> · trading now: ${s.trading ? 'yes' : 'no'}\n` +
    `bankroll: $${s.bankrollUsd.toFixed(2)} (realized ${s.realizedSol >= 0 ? '+' : ''}${s.realizedSol.toFixed(4)} SOL)\n` +
    `trade size: <b>${fmtAmount(s.sizeBand?.minQuote, s.sizeBand?.quote)}–${fmtAmount(s.sizeBand?.maxQuote, s.sizeBand?.quote)}</b>` +
    (s.sizeBand?.solPrice ? ` (SOL $${Number(s.sizeBand.solPrice).toFixed(0)})` : '') + '\n' +
    `trades: ${s.stats.tradesAttempted} attempted / ${s.stats.tradesSucceeded} ok · total est profit $${Number(s.stats.totalProfitUsd ?? 0).toFixed(2)}\n` +
    `telegram: <b>${s.tgOn ? 'ON' : 'off'}</b> · CEX auto: <b>${s.cexAuto ? 'ON' : 'off'}</b>\n` +
    `reply /help for commands`,

  pairsDigest: (r) =>
    (r.items.length
      ? `<b>📋 PAIRS — ${r.items.length} ready</b>\n` + r.items.map((x) => tgMessage.readyLine(x)).join('\n') + '\n'
      : `<b>📋 PAIRS — none above floor</b>\n`) +
    profitProjection(r.best) +
    `/buy executes the best · /buy force overrides the floor`,



  error: (e) => `<b>⚠️ ${esc(e.title)}</b>\n<code>${esc((e.detail || '').slice(0, 250))}</code>`,

  /** Health alert (scan failures, hung loop, process errors) + recovery. */
  health: (h) => h.ok
    ? `<b>✅ HEALTH RECOVERED — ${esc(h.kind)}</b>\n` +
      `downtime: ${Math.max(1, Math.round((h.downMs ?? 0) / 1000))}s · uptime: ${h.uptime ?? '?'}s`
    : `<b>🟠 HEALTH — ${esc(h.kind)} failing</b>\n` +
      `failures: ${h.count ?? 1} · uptime: ${h.uptime ?? '?'}s`,

  /** Another process is serving this bot token; this one will take over if it stops. */
  commandsConflict: (c) =>
    `<b>⚪ Commands answered elsewhere</b>\n` +
    `another instance is long-polling this bot token (local and deployed both poll) — it will handle /buy, /sell, /status, /pairs.\n` +
    `this instance retries every ${Math.max(1, Math.round((c?.pollMs ?? 3000) / 1000))}s and takes over automatically if that one stops.`,

  /** Telegram commands are OFF (TELEGRAM_COMMANDS!=1). */
  commandsOff: () =>
    `<b>⚪ Commands are off</b>\n` +
    `add <code>TELEGRAM_COMMANDS=1</code> to .env and restart to control the bot from here`,

  started: (bot) => `<b>🤖 APEXCO BOT STARTED</b>\n🩺 health: <b>${esc(bot.health ?? 'CHECKING')}</b> · uptime ${esc(bot.uptime ?? '—')}\n🔎 scanner: <b>${esc(bot.scanner ?? 'STARTING')}</b>\nwallet: <code>${esc(bot.wallet)}</code>\nDEX: <b>${esc(bot.dex ?? 'Jupiter')}</b> · CEX: <b>${esc(bot.cex ?? 'Binance')}</b>\n\n<b>TRACKED PAIRS (${bot.pairCount ?? 0})</b>\n${bot.pairs || 'none enabled'}\n\nauto-trade: <b>${bot.autoTrade ? 'ON' : 'OFF — SAFE SCAN MODE'}</b>\ncommands: <b>${bot.commandsOn ? 'ON — /buy /sell /status /pairs /help' : 'OFF — enable TELEGRAM_COMMANDS=1'}</b>\nmemory: ${bot.memoryTrades} trades learned`,

  /**
   * DEX↔DEX round trip landed (Jupiter venue → venue). The full fill report:
   * route, auto/manual, size in USD and the pair's own quote asset, realized
   * vs quoted edge (amounts first, bps for context), the landing signatures
   * and the bankroll the next size compounds from.
   */
  filled: (t) => {
    const sgn = (n) => `${Number(n) >= 0 ? '+' : ''}${Number(n).toFixed(1)}`;
    const realized = t.realizedText
      ?? `${t.realizedSol >= 0 ? '+' : ''}${Number(t.realizedSol ?? 0).toFixed(6)} SOL`;
    return `<b>✅ DEX TRADE FILLED — ${esc(t.pair)}</b>\n` +
      `route: <b>${esc(t.buyVenue)} → ${esc(t.sellVenue)}</b>${t.auto ? ' · auto' : ' · manual'}\n` +
      (Number.isFinite(Number(t.sizeUsd))
        ? `size: <b>$${Number(t.sizeUsd).toFixed(2)}</b>${Number.isFinite(Number(t.sizeQuote)) ? ` (${fmtAmount(t.sizeQuote, t.quote)})` : ''}\n`
        : '') +
      `realized: <b>${esc(realized)}</b>` +
      (Number.isFinite(Number(t.realizedUsd)) ? ` ($${Number(t.realizedUsd).toFixed(2)})` : '') +
      (t.quotedText ? ` vs quoted ${esc(t.quotedText)}` : '') + '\n' +
      // Dollars, never basis points: this is the line an operator judges the
      // fill by, so it states what the trip made (and what it was quoted to
      // make) in the same unit as the bankroll below.
      (Number.isFinite(Number(t.realizedUsd))
        ? `edge: ${sgnUsd(t.realizedUsd)} realized`
          + (Number.isFinite(Number(t.quotedUsd)) ? ` vs ${sgnUsd(t.quotedUsd)} quoted` : '') + '\n'
        : '') +
      (t.signatures?.length
        ? `tx: ${t.signatures.map((s) => link('view', `https://solscan.io/tx/${s}`)).join(' · ')}\n`
        : '') +
      `bankroll: $${Number(t.bankrollUsd ?? 0).toFixed(2)} (next size ×${t.compoundFactor?.toFixed?.(2) ?? '1.00'})`;
  },

  failed: (t) =>
    `<b>❌ TRADE FAILED — ${esc(t.pair)}</b>\n` +
    `${t.halfCompleted ? '⚠️ LEG 1 LANDED, recovery incomplete — check wallet!\n' : ''}` +
    `reason: <code>${esc((t.error || '').slice(0, 200))}</code>\n` +
    (t.realizedSol != null ? `realized: ${t.realizedSol.toFixed(6)} SOL\n` : '') +
    (t.signatures?.length ? `tx: ${t.signatures.map((s) => link('view', `https://solscan.io/tx/${s}`)).join(' · ')}\n` : '') +
    `attempts still within limits — bot continues`,

  skipped: (p) => `<b>⏭️ Skipped — ${esc(p.pair)}</b>\n${esc(p.error || 'not funded')}`,

  breaker: (b) => `<b>🛑 LOSS BREAKER — ${esc(b.pair)}</b>\n${b.lossStreak} consecutive losses · paused until ${new Date(b.until).toLocaleTimeString()} UTC`,
  protection: (p) => {
    const scope = p.scope === 'GLOBAL' ? '<b>ALL PAIRS</b>' : esc(p.scope);
    const detail = p.kind === 'MaxDrawdown'
      ? `drawdown $${Number(p.drawdown ?? 0).toFixed(2)} in window`
      : p.kind === 'StoplossGuard'
        ? `${p.count ?? '?'} losses in window${p.pair ? ` (last: ${esc(p.pair)})` : ''}`
        : `sum ${esc(p.sumText ?? fmtAmount(p.sumQuote, p.quote))} in window`;
    return `<b>🛑 PROTECTION — ${esc(p.kind)} ${scope}</b>\n${detail} · locked until ${new Date(p.until ?? Date.now()).toLocaleTimeString()} UTC`;
  },

  recovery: (t) =>
    `<b>🧲 RECOVERY DONE — ${esc(t.pair)}</b>\n` +
    `leg 2 failed but round trip completed on fallback venue\n` +
    `realized: <b>${t.realizedSol >= 0 ? '+' : ''}${t.realizedSol.toFixed(6)} SOL</b>${usd(t.realizedUsd) ? ` (${usd(t.realizedUsd)})` : ''}\n` +
    `tx: ${t.signatures.map((s) => link('view', `https://solscan.io/tx/${s}`)).join(' · ')}`,

  halfDone: (t) =>
    `<b>⚠️ HALF-DONE — ${esc(t.pair)}</b>\n` +
    `leg 1 landed, leg 2 could not complete. Position may be open in the wallet!\n` +
    `realized so far: <b>${t.realizedSol?.toFixed?.(6) ?? '?'} SOL</b>${usd(t.realizedUsd) ? ` (${usd(t.realizedUsd)})` : ''}\n` +
    (t.signatures?.length ? `tx: ${t.signatures.map((s) => link('view', `https://solscan.io/tx/${s}`)).join(' · ')}\n` : '') +
    `use the dashboard liquidation or sell manually`,

  test: (ok, info) => ok
    ? `<b>✅ Telegram wired</b>\n${esc(info)}`
    : `<b>❌ Telegram test failed</b>\n<code>${esc((info || '').slice(0, 200))}</code>`,

  /**
   * DEX leg's mirror of the CEX signal: same shape (route line, USD-first net,
   * projection, arm state) so an operator reads both the same way. Fires the
   * moment a pair clears its floor; `executing` marks the row auto mode is
   * about to fire.
   */
  dexSignal: (d) =>
    `<b>🔁 DEX SIGNAL — ${esc(d.pair)}</b>\n` +
    `buy ${esc(d.buyVenue)} → sell ${esc(d.sellVenue)}\n` +
    `estimated net: <b>${usd(d.profitUsd) ?? esc(d.profitText ?? '—')}</b>` +
    (usd(d.profitUsd) && d.profitText ? ` (${esc(d.profitText)})` : '') +
    ` on <b>${Number(d.sizeUsd ?? 0).toFixed(2)}</b> USD (${fmtAmount(d.sizeQuote, d.quote)})\n` +
    (d.floorText ? `floor ${esc(d.floorText)} · cleared\n` : '') +
    '<i>SIGNAL ONLY — no orders placed.</i>',

  cexSignal: (c) =>
    `<b>🌐 CEX SIGNAL — ${esc(c.pair)}</b>\n` +
    `${c.direction === 'buy-dex-sell-cex' ? 'buy DEX → sell Binance' : 'buy Binance → sell DEX'}\n` +
    `net: <b>${usd(c.profitUsd) ?? esc(c.profitText ?? '—')}</b>` +
    (usd(c.profitUsd) && c.profitText ? ` (${esc(c.profitText)})` : '') +
    ` on <b>${Number(c.sizeUsd ?? 0).toFixed(2)}</b> USD (${cexSizeQuote(c)})\n` +
    (c.walletNeed ? `wallet required: <b>${esc(c.walletNeed)}</b>` + (c.walletBalance ? ` · balance ${esc(c.walletBalance)}` : '') + '\n' : '') +
    qtyPlan(c.plan) +
    profitProjection(c) +
    `DEX reference ${Number(c.dexPx).toFixed(6)} · CEX bid/ask ${Number(c.cexBid).toFixed(6)} / ${Number(c.cexAsk).toFixed(6)}\n` +
    (c.executing ? 'executing…' : 'signal only — add Binance keys + AUTO_EXEC_ALL=1 (or CEX_AUTO_TRADE=1) with AUTO_TRADE=1 to auto-execute'),

  /** The CEX leg reports its size in USD first, then the pair's own quote side. */
  cexFilled: (t) =>
    `<b>✅ CEX TRADE FILLED — ${esc(t.pair)}</b>\n` +
    `${t.direction === 'buy-dex-sell-cex' ? 'buy DEX → sell Binance' : 'buy Binance → sell DEX'}\n` +
    `quoted: <b>${esc(t.profitText ?? '—')}</b>\n` +
    `size: <b>$${Number(t.cashQty ?? 0).toFixed(2)} USD</b> (${cexSizeQuote(t)})\n` +
    (t.cexFill ? `binance: ${esc(String(t.cexFill.status))} qty ${t.cexFill.executedQty}\n` : '') +
    (t.signatures?.length ? `dex tx: ${t.signatures.map((s) => link('view', `https://solscan.io/tx/${s}`)).join(' · ')}\n` : '') +
    `dex-side SOL delta: ${t.realizedSol >= 0 ? '+' : ''}${Number(t.realizedSol).toFixed(6)} SOL (CEX side in USDT)`,
};

/**
 * Telegram reports the CEX leg size in the pair's own quote asset (SOL for
 * X/SOL pairs, USDT for stable-quoted ones) — one decimal string the operator
 * can act on, never a USD notional or a 6-digit float. `fmtAmount` renders
 * SOL at 6 decimals and USDT at 4 so a hard $20 CEX floor reads 20.000000
 * SOL / 20.0000 USDT instead of a size printed in the wrong unit.
 */
function cexSizeQuote(c, solPrice) {
  const px = Number(solPrice) > 0 ? Number(solPrice) : 160;
  if (c.quote === 'SOL') return fmtAmount(c.sizeUsd / px, 'SOL');
  return fmtAmount(c.sizeUsd, c.quote);
}

/**
 * "what this edge is worth" — stated in the pair's own quote asset.
 *
 * Projection is linear in notional (the spread does not care about size), so
 * scaling the reported per-trade amount is exact: 10x the notional pays 10x.
 * A report whose amount is unknown prints nothing rather than a fake number.
 */
/**
 * Token quantities in order-ticket form: whole tokens above 1,000 (BONK is
 * millions), two decimals down to one, six below that (a fraction of a token).
 * `null` when the price is unknown — never "NaN BONK".
 */
function fmtQty(qty) {
  const v = Number(qty);
  if (!Number.isFinite(v) || !(v > 0)) return null;
  const dp = v >= 1000 ? 0 : v >= 1 ? 2 : 6;
  return v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/**
 * The $1 order plan — the lines an operator actually acts on:
 *
 *   for $1.00 profit — size $14.60
 *   buy 687,407 BONK on Raydium @ $0.0000213
 *   sell 687,407 BONK on Orca V2
 *
 * It states the size that yields exactly the target dollar and the token
 * quantity for BOTH legs of the round trip (the loop buys N and sells N back),
 * so the number can be read straight into an order ticket instead of being
 * derived from basis points. When the required size falls outside the bot's
 * own band, the plan says what the bot will really trade and what that nets —
 * a plan you cannot place is worse than no plan.
 */
function qtyPlan(p) {
  if (!p) return '';
  const base = String(p.base ?? '').toUpperCase();
  const qty = fmtQty(p.qty);
  const price = Number(p.priceUsd) > 0
    ? (Number(p.priceUsd) < 1 ? `$${Number(p.priceUsd).toPrecision(4)}` : usd(p.priceUsd))
    : null;
  const lines = [`for <b>${usd(p.targetUsd ?? 1) ?? '$1.00'}</b> profit — size <b>${usd(p.sizeUsd ?? p.needUsd) ?? '—'}</b>`];
  if (qty && p.buyVenue && p.sellVenue) {
    lines.push(`buy <b>${qty} ${esc(base)}</b> on ${esc(p.buyVenue)}${price ? ` @ ${price}` : ''}`);
    lines.push(`sell <b>${qty} ${esc(base)}</b> on ${esc(p.sellVenue)}`);
  }
  if (p.targetNotionalUsd != null) {
    lines.push(`wallet funding for $1 net target: <b>${esc(p.targetWalletNeed ?? 'unavailable')}</b>`);
    if (p.targetWithinCap === false) lines.push(`⚠️ needs ${usd(p.targetNotionalUsd)} trade size; current per-trade cap is ${usd(p.targetCapUsd)} — $1 target is not reachable within this cap`);
    else lines.push(`required trade notional: <b>${usd(p.targetNotionalUsd)}</b> (estimate)`);
  } else {
    lines.push('no positive net edge at this scan — $1 profit target cannot be estimated');
  }
  if (p.capped) lines.push(`⚠️ needs ${usd(p.needUsd)} — over the ${usd(p.bandMaxUsd)} cap, so at the cap this nets ${usd(p.atCapUsd)}`);
  else if (p.underMin) lines.push(`below the ${usd(p.bandMinUsd)} minimum — the bot trades ${usd(p.bandMinUsd)} and nets ${usd(p.atMinUsd)}`);
  return `${lines.join('\n')}\n`;
}

function profitProjection({ profitQuote, quote, sizeQuote }) {
  const amount = Number(profitQuote);
  if (!Number.isFinite(amount) || !(amount > 0)) return '';
  const size = Number(sizeQuote);
  const q = quote || 'SOL';
  const at10x = size > 0 ? fmtAmount((amount / size) * size * 10, q) : null;
  return `💰 ${fmtAmount(amount, q)} per trade` +
    (at10x ? ` · ${at10x} on 10× the size` : '') + '\n';
}

/** "0.100000 SOL" / "17.00 USDT" — the unit suffix is the pair's own quote. */
function fmtAmount(amount, quote) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '—';
  const q = quote || 'SOL';
  return `${n.toFixed(quoteDecimals(n, q))} ${q}`;
}

/**
 * "$12.34" — the primary unit every report leads with. Returns null when the
 * value is unknown, so templates fall back to the quote-asset amount instead
 * of printing "$NaN".
 */
function sgnUsd(n, d = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${usd(Math.abs(v), d)}`;
}

function usd(n, d = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return null;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

/** A venue price: 4dp above 1, significant digits for sub-dollar tokens. */
function fmtPx(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || !(v > 0)) return '—';
  return v >= 1 ? v.toFixed(4) : v.toPrecision(6);
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function link(text, url) { return `<a href="${url}">${text}</a>`; }
