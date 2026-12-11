/**
 * MCP server over the bot's control surface.
 *
 * The bot already had a control API (HTTP + dashboard token). MCP is the same
 * control surface spoken to an agent, so it is implemented ONCE here as a
 * transport-agnostic JSON-RPC handler and then exposed two ways:
 *
 *   - **stdio** — `node src/mcp.js` (what Claude Desktop / Claude Code and
 *     every MCP client spawns; the manifest in `mcp.json` points at it);
 *   - **streamable HTTP** — `POST /mcp` on the bot's own server, so a remote
 *     MCP client can reach a running bot.
 *
 * Deliberately dependency-free: MCP is JSON-RPC 2.0 over a line/JSON
 * transport, and a hand-rolled handler is ~200 lines instead of a dependency
 * tree in a trading bot. The protocol version is negotiated in `initialize`.
 *
 * SECURITY: these tools can trade real money. The HTTP transport is gated by
 * the same DASH_TOKEN as the dashboard (the caller passes it as a bearer
 * token or `?k=`), and the stdio transport is local-only by construction. A
 * tool that mutates state says so in its description, and `bot_trade` is
 * opt-in: it refuses unless the operator armed it.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

const ok = (result) => ({ jsonrpc: '2.0', id: null, result });
const err = (id, code, message, data = undefined) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) },
});

/** JSON-RPC error codes we use. */
export const RPC = { PARSE: -32700, INVALID_REQUEST: -32600, METHOD: -32601, INTERNAL: -32603, INVALID_PARAMS: -32602 };

/**
 * The tool catalogue. Each entry is a plain MCP tool descriptor plus a
 * `handler(ctx, args)` that returns `{ text }` (the MCP text content) or
 * throws (which becomes an MCP error result).
 *
 * The bot is reached through a small ADAPTER (see `localAdapter` /
 * `RemoteBot`), not through the Bot class directly: the same tools then work
 * against an in-process bot AND against a running bot over its HTTP API,
 * which is what lets an MCP client spawn this server and still see the live
 * bot instead of a second copy of it.
 */
export function buildTools({ bot, allowTrade = false }) {
  const json = (v) => JSON.stringify(v, null, 2);

  return [
    {
      name: 'bot_status',
      description: 'Live status of the Solana arbitrage bot: running flag, auto-trade, bankroll, realized profit, pair count, recent trade count and pool NAV. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const s = await bot.snapshot();
        return {
          text: json({
            running: s.running, autoTrade: s.autoTrade, scanning: s.scanning,
            bankrollUsd: s.bankrollUsd, realizedSol: s.stats?.realizedSol ?? 0,
            realizedProfitUsd: s.stats?.realizedProfitUsd ?? null,
            assignedProfitUsd: s.stats?.assignedProfitUsd ?? null,
            pairs: (s.pairs ?? []).length, enabled: (s.pairs ?? []).filter((p) => p.enabled).length,
            tradesSucceeded: s.stats?.tradesSucceeded ?? 0,
            tradesAttempted: s.stats?.tradesAttempted ?? 0,
            pool: s.pool ? { navUsd: s.pool.navUsd, sharePrice: s.pool.sharePrice, members: s.pool.members?.length ?? 0 } : null,
            at: new Date().toISOString(),
          }),
        };
      },
    },
    {
      name: 'bot_opportunities',
      description: 'The current ranked arbitrage opportunities (venue route, quoted edge in bps, size in USD, liquidity) as the scanner last measured them. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'max rows (default 10)' } },
        additionalProperties: false,
      },
      handler: async ({ args }) => {
        const limit = Math.min(50, Math.max(1, Number(args?.limit ?? 10)));
        const rows = (await bot.opportunities()).slice(0, limit).map((o, i) => ({
          index: i, pair: o.pair, buyVenue: o.buyVenue, sellVenue: o.sellVenue,
          netBps: o.netBps, sizeUsd: o.sizeUsd, profitUsd: o.profitUsd, quote: o.quote,
        }));
        return { text: json({ count: rows.length, opportunities: rows, at: new Date().toISOString() }) };
      },
    },
    {
      name: 'bot_screener',
      description: 'The cross-venue screener rows: from-venue, to-venue, profit percent, base/quote symbol and the book depth (asks/bids) for every priced pair. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'max rows (default 25)' } },
        additionalProperties: false,
      },
      handler: async ({ args }) => {
        const limit = Math.min(100, Math.max(1, Number(args?.limit ?? 25)));
        const rows = (await bot.screenerView()).slice(0, limit);
        return { text: json({ count: rows.length, rows, at: new Date().toISOString() }) };
      },
    },
    {
      name: 'bot_signals',
      description: 'Recent signals recorded by the open CoinGecko signal provider, with the pair they point at. Read-only.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', description: 'max rows (default 20)' }, source: { type: 'string', description: 'coingecocko' } },
        additionalProperties: false,
      },
      handler: async ({ args }) => {
        const limit = Math.min(100, Math.max(1, Number(args?.limit ?? 20)));
        const rows = (await bot.signalBook()).recent ?? [];
        const filtered = args?.source ? rows.filter((r) => r.source === args.source) : rows;
        return { text: json({ count: filtered.length, signals: filtered.slice(0, limit), at: new Date().toISOString() }) };
      },
    },
    {
      name: 'bot_pairs',
      description: 'The configured trading pairs with their size, thresholds and current quote. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const rows = (await bot.snapshot()).pairs ?? [];
        return {
          text: json({
            count: rows.length,
            pairs: rows.map((p) => ({
              id: p.id, enabled: p.enabled, amountUsd: p.amountUsd ?? null,
              minProfitBps: p.minProfitBps ?? null, quote: p.quote ?? null,
              lastNetBps: p.lastNetBps ?? null, signalBoost: p.signalBoost ?? null,
            })),
          }),
        };
      },
    },
    {
      name: 'bot_scan',
      description: 'Trigger a scan now and report the result. Read-only with respect to funds (it prices pairs, it never trades).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const out = await bot.sweepOnce();
        return { text: json({ ok: true, mode: 'sweep', result: out ?? null, at: new Date().toISOString() }) };
      },
    },
    {
      name: 'bot_pool',
      description: 'Member-pool state: NAV, share price, members, and the profit reconciliation (bot profit vs assigned profit). Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => {
        const pool = await bot.pool();
        if (!pool) return { text: json({ enabled: false }) };
        return {
          text: json({
            enabled: true,
            summary: pool,
            reconcile: await bot.poolReconcile(),
          }),
        };
      },
    },
    {
      name: 'bot_protections',
      description: 'The windowed protection guards (stoploss, drawdown, low-profit) with their current lock state. Read-only.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({ text: json(await bot.protectionsView()) }),
    },
    {
      name: 'bot_set_pair',
      description: 'Enable or disable a trading pair, or change its USD size. MUTATES the bot configuration.',
      inputSchema: {
        type: 'object',
        properties: {
          pair: { type: 'string', description: 'pair id, e.g. SOL/USDC' },
          enabled: { type: 'boolean' },
          amountUsd: { type: 'number', description: 'notional in USD' },
        },
        required: ['pair'],
        additionalProperties: false,
      },
      handler: async ({ args }) => {
        const id = String(args?.pair ?? '');
        if (!(await bot.getPair(id))) throw new Error(`unknown pair ${id}`);
        if (args?.enabled != null) await bot.setPairEnabled(id, !!args.enabled);
        if (args?.amountUsd != null) await bot.setPairAmount(id, Number(args.amountUsd));
        return { text: json({ ok: true, pair: id, enabled: args?.enabled ?? null, amountUsd: args?.amountUsd ?? null }) };
      },
    },
    {
      name: 'bot_trade',
      description: 'Execute the arbitrage opportunity at a given index of the latest scan. MUTATES funds — disabled unless the operator armed it (MCP_ALLOW_TRADE=1).',
      inputSchema: {
        type: 'object',
        properties: { index: { type: 'integer', description: 'opportunity index (default 0)' } },
        additionalProperties: false,
      },
      handler: async ({ args }) => {
        if (!allowTrade) throw new Error('trading via MCP is disabled — set MCP_ALLOW_TRADE=1 to arm it');
        const idx = Number.isFinite(Number(args?.index)) ? Number(args.index) : 0;
        const op = (await bot.opportunities())[idx];
        if (!op) throw new Error(`no opportunity at index ${idx}`);
        const record = await bot.executeOpportunity(op);
        return { text: json({ ok: record?.status === 'confirmed', status: record?.status, pair: op.pair, record }) };
      },
    },
  ];
}

/**
 * The in-process adapter: the same surface as `RemoteBot`, backed by a live
 * Bot object. Async everywhere so the tool handlers do not care which
 * adapter they are talking to.
 */
export function localAdapter(bot) {
  return {
    isAdapter: true,
    snapshot: async () => bot.snapshot(),
    opportunities: async () => bot.opportunities ?? [],
    screenerView: async () => bot.screenerView?.() ?? [],
    signalBook: async () => ({ recent: bot.signalBook?.recent?.({ limit: 50 }) ?? [] }),
    getPair: async (id) => bot.getPair(id) ?? null,
    setPairEnabled: async (id, enabled) => bot.setPairEnabled(id, enabled),
    setPairAmount: async (id, usd) => bot.setPairAmount(id, usd),
    sweepOnce: async () => bot.sweepOnce?.() ?? null,
    pool: async () => bot.pool?.summary?.() ?? null,
    poolReconcile: async () => bot.poolReconcile?.() ?? null,
    protectionsView: async () => bot.protectionsView?.() ?? {},
    executeOpportunity: async (op) => bot.executeOpportunity(op, { auto: false, bypassCooldown: true }),
  };
}

/** MCP server: transport-agnostic JSON-RPC handler. */
export class McpServer {
  constructor({ bot, allowTrade = false, name = 'solana-arb-bot', version = '1.0.0' } = {}) {
    this.bot = bot;
    this.name = name;
    this.version = version;
    // The bot may already BE an adapter (RemoteBot) — `localAdapter` is only
    // applied to a raw in-process Bot.
    this.tools = buildTools({ bot: bot?.isAdapter ? bot : localAdapter(bot), allowTrade });
    this.initialized = false;
  }

  /** The tool descriptors (the `tools/list` payload). */
  list() {
    return this.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  /**
   * Handle one JSON-RPC message. Returns the response object, or null for a
   * notification (which must not be answered).
   */
  async handle(msg) {
    if (!msg || typeof msg !== 'object') return err(null, RPC.INVALID_REQUEST, 'invalid request');
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    try {
      switch (method) {
        case 'initialize': {
          this.initialized = true;
          return ok({
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: this.name, version: this.version },
          });
        }
        case 'notifications/initialized':
        case 'initialized':
          return null;
        case 'ping':
          return ok({});
        case 'tools/list':
          return ok({ tools: this.list() });
        case 'tools/call': {
          const name = params?.name;
          const tool = this.tools.find((t) => t.name === name);
          if (!tool) return err(id, RPC.METHOD, `unknown tool: ${name}`);
          const out = await tool.handler({ bot: this.bot, args: params?.arguments ?? {} });
          return ok({ content: [{ type: 'text', text: out?.text ?? '' }], isError: false });
        }
        default:
          if (isNotification) return null;
          return err(id, RPC.METHOD, `method not found: ${method}`);
      }
    } catch (e) {
      const message = String(e?.message ?? e).slice(0, 300);
      if (isNotification) return null;
      // A tool failure is a protocol-level error result, not a transport error:
      // the client must be able to read the message and try something else.
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: message }], isError: true } };
    }
  }
}

/**
 * stdio transport: newline-delimited JSON-RPC on stdin/stdout.
 * NOTHING else may write to stdout in this mode — logs go to stderr.
 */
export function startStdioServer({ bot, allowTrade = false, input = process.stdin, output = process.stdout } = {}) {
  const server = new McpServer({ bot, allowTrade });
  let buffer = '';
  let queue = Promise.resolve();

  const handleLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      output.write(`${JSON.stringify(err(null, RPC.PARSE, 'invalid JSON'))}\n`);
      return;
    }
    queue = queue.then(async () => {
      const res = await server.handle(msg);
      if (res) output.write(`${JSON.stringify(res)}\n`);
    }).catch((e) => {
      output.write(`${JSON.stringify(err(msg?.id ?? null, RPC.INTERNAL, String(e?.message ?? e).slice(0, 200)))}\n`);
    });
  };

  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line);
    }
  });
  input.on('end', () => { if (buffer.trim()) handleLine(buffer); });

  return {
    server,
    close() { input.removeAllListeners('data'); input.removeAllListeners('end'); },
  };
}

/** HTTP transport: a request handler for POST /mcp (JSON body, JSON answer). */
export function mcpHttpHandler({ bot, allowTrade = false, authed = () => true, name, version } = {}) {
  const server = new McpServer({ bot, allowTrade, name, version });
  return async (req, res) => {
    if (!authed(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: RPC.INVALID_REQUEST, message: 'unauthorized' } }));
    }
    let raw = '';
    try {
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 5e6) { req.destroy(); return; }
      }
    } catch { /* client gone */ }
    let msg;
    try { msg = JSON.parse(raw || '{}'); } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(err(null, RPC.PARSE, 'invalid JSON')));
    }
    const out = await server.handle(msg);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(out ?? { jsonrpc: '2.0', id: msg?.id ?? null, result: {} }));
  };
}

/* ------------------------------------------------------------------ *
 * stdio entrypoint: `node src/mcp.js`
 *
 * An MCP client spawns this process and talks JSON-RPC over its stdin
 * and stdout. It must talk to the bot that is ALREADY RUNNING, so the
 * default is the HTTP adapter against the local dashboard; a raw in-
 * process Bot is only used when MCP_LOCAL=1 asks for it.
 *
 * NOTHING may write to stdout here except the JSON-RPC answers, so
 * every log line goes to stderr.
 * ------------------------------------------------------------------ */
const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  } catch { return false; }
})();

if (isMain) {
  const { RemoteBot } = await import('./mcp-remote.js');
  const allowTrade = process.env.MCP_ALLOW_TRADE === '1';
  let bot;
  if (process.env.MCP_LOCAL === '1') {
    // A standalone bot in THIS process (read-mostly; it does not start the
    // scan loop). Useful when no dashboard is running.
    const { loadConfig } = await import('./config.js');
    const { Bot } = await import('./bot.js');
    bot = localAdapter(new Bot({ config: loadConfig() }));
  } else {
    bot = new RemoteBot({
      baseUrl: process.env.MCP_BOT_URL || `http://127.0.0.1:${process.env.PORT || 8791}`,
      token: process.env.DASH_TOKEN || '',
    });
  }
  startStdioServer({ bot, allowTrade });
  process.stderr.write(`[mcp] solana-arb-bot MCP server ready (trade ${allowTrade ? 'ARMED' : 'disabled'})\n`);
}
