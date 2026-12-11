/**
 * An HTTP-backed view of a RUNNING bot.
 *
 * The stdio MCP server is spawned by an MCP client (Claude Desktop, Claude
 * Code, …) as a separate process. It must therefore talk to the bot that is
 * already running — not boot a second copy of it, which would open a second
 * wallet, a second pool ledger and a second scan loop.
 *
 * So the tools are served against THIS adapter, which speaks the bot's own
 * dashboard API: `GET /api/state` for everything the tools read, and the
 * documented POSTs for the two that mutate. It implements exactly the small
 * surface `buildTools` uses, so the same tool catalogue works over stdio and
 * over the in-process HTTP transport.
 *
 * The token is the DASH_TOKEN the dashboard already uses. It is read from the
 * environment, never from argv (argv is visible in the process list).
 */

const DEFAULT_URL = 'http://127.0.0.1:8791';

export class RemoteBot {
  /**
   * @param {object} o
   * @param {string} [o.baseUrl] the running bot's dashboard base URL
   * @param {string} [o.token]   DASH_TOKEN (may be empty for a local-only bot)
   * @param {number} [o.timeoutMs]
   */
  constructor({ baseUrl = process.env.MCP_BOT_URL || DEFAULT_URL, token = process.env.DASH_TOKEN || '', timeoutMs = 15_000 } = {}) {
    this.isAdapter = true;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.token = String(token);
    this.timeoutMs = Number(timeoutMs) || 15_000;
    this._state = null;
    this._stateAt = 0;
  }

  async _req(method, path, body = null) {
    const url = new URL(this.baseUrl + path);
    if (this.token) url.searchParams.set('k', this.token);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : null,
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`bot API ${method} ${path} → HTTP ${res.status}: ${text.slice(0, 160)}`);
      try { return JSON.parse(text || '{}'); } catch { throw new Error(`bot API ${path} returned non-JSON`); }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The live snapshot. Cached for a second: several tools read the same state
   * in one agent turn, and each read is a full dashboard poll.
   */
  async state({ fresh = false } = {}) {
    if (!fresh && this._state && Date.now() - this._stateAt < 1000) return this._state;
    this._state = await this._req('GET', '/api/state');
    this._stateAt = Date.now();
    return this._state;
  }

  /** The tools read through a few accessors — this is the adapter surface. */
  async snapshot() { return this.state(); }
  async opportunities() { return (await this.state()).opportunities ?? []; }
  async screenerView() { return (await this.state()).screener ?? []; }
  async signalBook() { return (await this.state()).signals ?? { recent: [] }; }
  async getPair(id) { return (await this.state()).pairs?.find((p) => p.id === id) ?? null; }
  async pool() { return (await this.state()).pool ?? null; }
  async poolReconcile() { return (await this.state()).poolReconcile ?? null; }
  async protectionsView() { return (await this.state()).protections ?? {}; }

  async setPairEnabled(id, enabled) { await this._req('POST', `/api/pairs/${encodeURIComponent(id)}/toggle`, { enabled }); }
  async setPairAmount(id, amountUsd) { await this._req('POST', `/api/pairs/${encodeURIComponent(id)}/amount`, { amountUsd }); }
  async sweepOnce() { return this._req('POST', '/api/scan'); }
  async executeOpportunity(op) {
    const idx = (await this.opportunities()).findIndex((o) => o.pair === op?.pair);
    if (idx < 0) throw new Error(`no opportunity for ${op?.pair}`);
    return this._req('POST', '/api/trade', { index: idx });
  }
}
