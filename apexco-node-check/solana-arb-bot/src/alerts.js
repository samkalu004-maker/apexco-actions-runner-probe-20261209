/**
 * Multi-channel alert router.
 *
 * The most useful property of any event source is that a single event can be
 * pushed to Telegram, Discord, a webhook, a browser, whatever the operator
 * already runs. This module gives the bot the same property for the events it
 * already knows about (a signal, a filled trade, a protection lock, a pool
 * deposit), so the operator is not forced into one chat app.
 *
 * Rules:
 *   - every channel is BEST EFFORT: a dead Discord webhook must never throw
 *     into the trading path, so `send()` resolves with a per-channel report
 *     instead of rejecting;
 *   - a per-key cooldown stops the same alert from spamming (e.g. one signal
 *     re-delivered every 30s);
 *   - the Telegram channel reuses the bot's existing notifier, so there is one
 *     message queue and one rate-limit story.
 */

/** Channel kinds. */
export const CHANNEL = { TELEGRAM: 'telegram', DISCORD: 'discord', WEBHOOK: 'webhook' };

export class AlertRouter {
  /**
   * @param {object} o
   * @param {object} [o.telegram]   the bot's TelegramNotifier (already configured)
   * @param {Array}  [o.channels]  [{ kind, url, name }] — kind: discord|webhook
   * @param {number} [o.cooldownMs] per-key cooldown (default 60s)
   * @param {number} [o.timeoutMs]  per-request timeout (default 10s)
   */
  constructor({ telegram = null, channels = [], cooldownMs = 60_000, timeoutMs = 10_000 } = {}) {
    this.telegram = telegram;
    this.channels = (channels ?? []).filter((c) => c && c.url);
    this.cooldownMs = Number(cooldownMs) || 60_000;
    this.timeoutMs = Number(timeoutMs) || 10_000;
    this.lastAt = new Map(); // key -> epoch ms of the last delivery
    this.sent = 0;
    this.failed = 0;
    this.lastError = null;
    this.log = []; // bounded ring of the last deliveries
  }

  get configured() {
    return Boolean(this.telegram?.configured) || this.channels.length > 0;
  }

  /** Channel names for the dashboard. */
  summary() {
    return {
      configured: this.configured,
      channels: [
        ...(this.telegram?.configured ? [{ kind: CHANNEL.TELEGRAM, name: 'telegram', ok: true }] : []),
        ...this.channels.map((c) => ({ kind: c.kind ?? CHANNEL.WEBHOOK, name: c.name ?? c.kind ?? 'webhook', ok: true })),
      ],
      sent: this.sent,
      failed: this.failed,
      lastError: this.lastError,
      cooldownSec: Math.round(this.cooldownMs / 1000),
      recent: this.log.slice(-10).reverse(),
    };
  }

  _allow(key) {
    if (!key) return true;
    const now = Date.now();
    const last = this.lastAt.get(key) ?? 0;
    if (now - last < this.cooldownMs) return false;
    this.lastAt.set(key, now);
    if (this.lastAt.size > 200) {
      // Bound the map: drop the oldest half (Map preserves insertion order).
      const drop = [...this.lastAt.keys()].slice(0, 100);
      for (const k of drop) this.lastAt.delete(k);
    }
    return true;
  }

  _remember(entry) {
    this.log.push(entry);
    if (this.log.length > 50) this.log.splice(0, this.log.length - 50);
  }

  /**
   * Fan one alert out to every configured channel.
   *
   * @param {string} kind    event kind ('signal', 'trade', 'lock', 'pool')
   * @param {string} title   short headline
   * @param {string} body    optional detail
   * @param {object} [meta]  structured payload (also posted verbatim to webhooks)
   * @param {object} [o]     { key } — dedupe key; { force } bypasses the cooldown
   * @returns {Promise<{sent: number, failed: number, skipped: boolean, results: object[]}>}
   */
  async send(kind, title, body = '', meta = {}, { key = null, force = false } = {}) {
    if (!this.configured) return { sent: 0, failed: 0, skipped: true, results: [] };
    if (!force && !this._allow(key ?? `${kind}:${title}`)) {
      return { sent: 0, failed: 0, skipped: true, results: [] };
    }
    const at = new Date().toISOString();
    const text = body ? `${title}\n${body}` : title;
    const results = [];

    // Telegram — the bot's own notifier, one queue, one rate-limit story.
    if (this.telegram?.configured) {
      try {
        const ok = this.telegram.send(`<b>${escapeHtml(String(title))}</b>${body ? `\n${escapeHtml(String(body))}` : ''}`);
        results.push({ kind: CHANNEL.TELEGRAM, ok });
      } catch (e) {
        results.push({ kind: CHANNEL.TELEGRAM, ok: false, error: String(e?.message ?? e).slice(0, 120) });
      }
    }

    for (const c of this.channels) {
      const kindC = c.kind ?? CHANNEL.WEBHOOK;
      try {
        if (kindC === CHANNEL.DISCORD) {
          const content = body ? `**${title}**\n${body}` : `**${title}**`;
          const res = await this._post(c.url, { content }, c.headers);
          results.push({ kind: kindC, ok: res.ok, status: res.status, name: c.name });
        } else {
          const res = await this._post(c.url, { type: kind, title, body, meta, at }, c.headers);
          results.push({ kind: kindC, ok: res.ok, status: res.status, name: c.name });
        }
      } catch (e) {
        results.push({ kind: kindC, ok: false, error: String(e?.message ?? e).slice(0, 140), name: c.name });
      }
    }

    const sent = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    this.sent += sent;
    this.failed += failed;
    this.lastError = results.find((r) => !r.ok)?.error ?? results.find((r) => !r.ok)?.status ?? null;
    this._remember({ at, kind, title, sent, failed, results });
    return { sent, failed, skipped: false, results };
  }

  async _post(url, payload, headers = {}) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      err.status = res.status;
      throw err;
    }
    return { ok: true, status: res.status };
  }
}

/** Minimal HTML escaping for the Telegram channel (which parses a subset). */
export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
