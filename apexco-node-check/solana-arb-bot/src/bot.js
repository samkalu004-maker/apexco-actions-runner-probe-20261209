import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Scanner } from './scanner.js';
import { JupiterClient } from './jupiter.js';
import { Executor } from './executor.js';
import { nowIso, fmt, shortKey, toRawAmount } from './utils.js';
import { MINTS, DECIMALS, pairSettings, sizeBandUsd, DEFAULT_TRADE_SIZE_USD } from './config.js';
import { edgeInQuote, fmtQuote, quoteAsset, quoteToUsd, usdToQuote, FALLBACK_SOL_USD } from './units.js';
import { TradeMemory } from './memory.js';
import { TelegramNotifier, TelegramCommands, tgMessage, TELEGRAM_ACTION_KEYBOARD } from './telegram.js';
import { BinanceClient } from './binance.js';
import { fetchVenueTickers, DISABLED_CEX_VENUES } from './venues.js';
import { scanCrossVenue, scanRegionalCross, venueHealth } from './cexarb.js';
import { canExecute as venueCanExecute, credentialCheck, crossVenueAutoExecutionAllowed, executorFor, regionBlockError, rowAssets, buildVenueExecutionTelemetry } from './venue-exec.js';
import { DexDiscovery, dexDiscoveryView } from './discovery.js';
import { SizePlanner, buildLadder, fixedCostUsd, walkBook } from './sizer.js';
import { RETIRE_DEFAULTS, addEvidence, peakOf, retireVerdict } from './retire.js';
import { PublicKey, Connection } from './stubs.js';
import { PoolLedger, scanDeposits, applyHeliusDelivery } from './pool.js';
import { SignalBook, pollOpenSignals, SOURCE, SOURCE_NAMES } from './signals.js';
import { GeckoTerminalClient, resolvePrices, buildPriceRows, feedHints, poolHints, FEED_SOURCE } from './pricefeed.js';
import { AlertRouter } from './alerts.js';
import { installBackgroundRunner } from './background.js';

/**
 * Orchestrates the scan loop, opportunity tracking, auto/manual execution,
 * and position/PnL bookkeeping. Emits events for the dashboard & CLI.
 */
// Process-level health handlers are armed once per process (first Bot wins).
let _healthArmed = false;

// The wallet rule every sizing path shares: one SOL-quoted trade may spend at
// most WALLET_SPEND_PCT of the SOL balance (default 30%), never the gas reserve
// (that pays the trade's own transaction fees), and never more than $5. The
// fraction lives in config so it is an env knob; this is only the fallback, so
// the per-trade clamp, the planner's ceiling and the "why is nothing trading?"
// view can never disagree about it.
const DEFAULT_WALLET_MAX_FRACTION = 0.3;
// Fallback only: the reserve is a DOLLAR figure (GAS_RESERVE_USD, default $5)
// converted to SOL at the live price by `_gasReserveSol()`. A fixed SOL amount
// silently changes meaning every time the SOL price moves — 0.03 SOL was ~$8 in
// a $250 SOL market and ~$2.50 at $82 — and a large one eats a small wallet.
const WALLET_GAS_RESERVE_SOL = 0.03;
// Hard ceiling on what the wallet rule may authorize per trade, in USD. The
// fraction alone scales with the balance, so a well-funded wallet could put a
// large notional into one quote; $5 is the owner's per-trade risk limit and it
// binds every wallet-funded path — the scan clamp, the size planner, auto-size
// and the dashboard's "ceiling per trade" — because they all read the rule
// through `_walletAffordableUsd`.
export const WALLET_MAX_USD = 5;
// A standing wallet cap only re-announces itself after moving this far, so an
// unchanged limit is not re-logged on every 10s scan.
const SIZE_CAP_ANNOUNCE_USD = 1;

/**
 * An RPC URL with any credential in its query string masked.
 *
 * `/api/state` goes to every dashboard session — a laptop, a phone, a token
 * pasted into a tablet — and a provider URL like
 * `https://mainnet.helius-rpc.com/?api-key=…` puts a billable key in the
 * response body of a routine poll. The host stays readable (the operator still
 * needs to know which endpoint the bot is on); only the secret is hidden, and a
 * glimpsed prefix is kept so two different keys can be told apart.
 */
export function maskUrlSecret(url) {
  if (url == null) return url; // pass-through, so a missing URL stays missing
  const s = String(url);
  if (!s) return s;
  return s.replace(/([?&](?:api[-_]?key|key|token|secret|access[-_]?token)=)([^&#\s]+)/gi,
    (_, prefix, value) => `${prefix}${value.length > 6 ? `${value.slice(0, 3)}…${value.slice(-2)}` : '***'}`);
}

export class Bot {
  constructor({ config }) {
    this.config = config;
    this.memory = new TradeMemory();
    this.telegram = new TelegramNotifier({
      token: config.telegramToken,
      chatId: config.telegramChatId,
    });
    // Two-way Telegram: /buy executes, /sell stops (armed by TELEGRAM_COMMANDS=1).
    // Update handling is chat-locked to TELEGRAM_CHAT_ID inside the receiver.
    this.tgCommandsOn = process.env.TELEGRAM_COMMANDS === '1';
    this.tgCommands = new TelegramCommands({
      notifier: this.telegram,
      chatId: config.telegramChatId,
      onCommand: (cmd, text) => this._handleTgCommand(cmd, text),
    });
    // Seed per-pair adaptive floors from history BEFORE the scanner exists —
    // the scanner reads them through pairSettings(config, pair).
    // (enabledPairs/listeners must exist before this loop: a pair paused in
    // memory touches both — initializing them later crashed at boot.)
    // Pairs default to enabled unless the catalog marks them
    // `defaultEnabled: false` (structurally unprofitable ones — see
    // config.DEFAULT_PAIRS). Toggling them on in the dashboard still works.
    this.enabledPairs = new Set(config.pairs.filter((p) => p.defaultEnabled !== false).map((p) => p.id));
    this.listeners = new Set();
    for (const p of this.config.pairs) {
      const base = p.minProfitBps ?? config.minProfitBps;
      p._adaptiveMinBps = this.memory.adaptiveMinBps(p.id, base);
      if (this.memory.pairMeta[p.id]?.pausedUntil > Date.now()) {
        this.enabledPairs.delete(p.id);
        p._pausedByMemory = true;
        this.emit({ type: 'pair-paused', pair: p.id });
      }
    }
    this.jupiter = new JupiterClient({
      apiKey: config.jupApiKey,
      maxPerMinute: config.jupApiKey ? 55 : 26, // stay safely under tier limits
    });
    this.scanner = new Scanner({ jupiter: this.jupiter, config });
    config.jupiter = this.jupiter; // executor reaches the client through config
    // Size planner: quotes the round trip at several USD sizes and reports the
    // size that actually makes the spread pay (fixed fees need size, impact
    // punishes it). Results are per-pair suggestions — never applied silently.
    this.sizePlanner = new SizePlanner({ jupiter: this.jupiter, config, scanner: this.scanner });
    this.sizePlans = new Map();   // pairId -> latest plan
    this._lastPlanAt = 0;         // auto-plan throttle (claimed per attempt)
    this._planning = false;       // one plan at a time (it spends quotes)
    this._planBlocked = null;     // why the last auto-plan could not produce a size
    this._lastPlanError = null;   // dedupe: the same cause is one event, not one/cycle
    // CEX leg (Binance): public tickers always available; signed trading only
    // with API keys, and only when cexAutoTrade + autoTrade are both on.
    this.binance = new BinanceClient(config.binance ?? {});
    // CEX trade size: the hard $5 the CEX leg runs at every CEX trade.
    this.binance.cexTradeSizeUsd = config.cexTradeSizeUsd > 0 ? config.cexTradeSizeUsd : 0;
    // LIVE MAINNET ONLY. Every order this bot sends is a real order against
    // the configured Binance account: there is no paper wallet, no dry-run /
    // rehearsal path, no testnet routing and no simulated-fill ledger. A
    // process without Binance keys cannot place CEX orders at all, so it stays
    // scan-and-alert.
    this.cexOpportunities = []; // best DEX↔CEX spread per scanned pair
    this._cexAlertAt = new Map(); // pair:direction -> ms of last Telegram alert
    this._dexAlertAt = new Map(); // pair -> ms of last per-pair DEX signal alert
    // ---- Multi-user pool (DEPOSITS.md Phase 1) ----
    // Off-chain share ledger, created only when POOL_ENABLED=1 so the
    // single-user default pays nothing for it. The ledger holds no keys and
    // moves no money — it records deposits the chain already received.
    this.pool = config.pool?.enabled
      ? new PoolLedger({
          file: config.pool.file,
          lockDays: config.pool.lockDays,
          minDepositSol: config.pool.minDepositSol,
          perfFeeBps: config.pool.perfFeeBps,
        })
      : null;
    this._poolPollAt = 0;
    this._poolPolling = false;
    // The wallet's live value (solvency check) — never written into the books.
    this._poolWalletUsd = null;
    this._poolWalletAt = 0;
    // ---- Open signal provider (CoinGecko) ----
    // A provider may only PRIORITISE a pair. The trade itself still has to
    // clear the bot's own on-chain re-quote and snipe gate, so a wrong or
    // stale signal can cost a scan, never a position.
    this.signalBook = new SignalBook({
      ttlMs: config.signals?.ttlMs ?? 5 * 60_000,
      max: config.signals?.max ?? 400,
    });
    // Regular fresh prices for EVERY tracked mint on its own cadence, plus a
    // reference DEX↔CEX basis across all swept venues — the two things the
    // budget-rotated ladder cannot promise (it prices only the pairs its quote
    // budget reaches, vs Binance only). Reference-grade: refreshes the price
    // column and can prioritise a pair, never enters the executable table.
    this.geckoClient = new GeckoTerminalClient({ timeoutMs: config.signals?.priceFeed?.timeoutMs ?? 12_000 });
    this._priceFeedBusy = false;
    this._priceFeedErrors = [];
    this._venueBooksAt = 0;        // epoch ms of the last venue sweep with rows
    this._lastPricesAt = 0;        // epoch ms of the Jupiter price snapshot
    // Per-token USD price history: one point per completed scan cycle from the
    // batched Jupiter price call. The chart pane reads this — without a series
    // it could only ever draw a single point, or invent movement.
    this._priceSeries = new Map(); // symbol -> { symbol, points: [{ t, usd }] }
    this._priceSeriesMax = 240;
    // The last open-API signal snapshot (CoinGecko) and its cadence/error
    // state, so the dashboard can say "the provider is down" instead of
    // showing an empty table that looks like a quiet market.
    this.screenerRows = [];
    this._scannerSignalsAt = 0;
    this._scannerError = null;
    // ---- Alert fan-out (Telegram + Discord + webhooks) ----
    // One event, every channel the operator already runs.
    this.alerts = new AlertRouter({
      telegram: this.telegram,
      channels: config.alerts?.channels ?? [],
      cooldownMs: config.alerts?.cooldownMs ?? 60_000,
    });
    // Watched wallet tokens are valued at every price update, so NAV
    // (wallet SOL + USDC + USDT at the current price) is re-pushed into the
    // ledger there rather than only when a trade lands.
    // ---- Background runner: fire-and-forget read-only surfaces ----
    // The DEX rotation is the only path that makes money. The cross-venue CEX
    // sweep (7 venue calls, megabytes of ticker books), the DexScreener pool
    // discovery, CoinGecko signals, and the open-API price feed are all
    // read-only: they feed the dashboard and the rotation's priority ordering,
    // but they never spend the Jupiter quote budget and never authorise a
    // trade. Awaiting them inside the 10s cycle let a slow or rate-limited
    // provider stretch a tick into a minute and starve the DEX rotation. So
    // they run as background tasks: the cycle kicks them off and moves on.
    // Each named task has a single-flight guard so a slow sweep cannot stack
    // behind itself. Failures are routed to onerror (emit event + health
    // update) so they are still visible, just not on the critical path.
    installBackgroundRunner(this);
    // ---- Cross-venue CEX arbitrage + DEX pool discovery ----
    // Both are timer-throttled, read-only research surfaces: they add evidence
    // to the dashboard (and to Telegram's context) without spending any of the
    // Jupiter quote budget the DEX scan needs. `cexArb` is the last cross-venue
    // sweep, `venueStatus` is per-venue health, `dexPools` is the DexScreener
    // pool view. See `_scanCexArb` / `_refreshDexDiscovery`.
    this.cexArb = null;
    this.cexArbRegional = null;
    this.venueStatus = [];
    this.dexPools = null;
    this._cexArbAt = 0;
    this._dexDiscoveryAt = 0;
    this.discovery = new DexDiscovery({
      ttlMs: config.cexArb?.discovery?.ttlMs ?? 300_000,
      minLiquidityUsd: config.cexArb?.discovery?.minLiquidityUsd ?? 20_000,
      chains: config.cexArb?.discovery?.chains?.length ? config.cexArb.discovery.chains : undefined,
    });
    // Failed-trade Telegram alerts are throttled per (pair, reason): the auto
    // path retries every cycle, so one broken dependency (a refused region, a
    // rejected key, an unfunded direction) otherwise sends the same message
    // every 10s forever.
    this._tradeFailAlertAt = new Map(); // pair|reason -> { lastAt, suppressed }
    this._lastScanByPair = new Map(); // pairId -> latest scanPair result (feeds CEX eval)
    // Does the wallet already own a token account for a pair's base mint? The
    // FIRST trade in a token creates one and pays rent for it (~0.00204 SOL);
    // every later trade reuses it for free. Cached for two minutes so the snipe
    // gate can charge the rent exactly when it is about to be spent.
    this._ataCache = new Map(); // pairId -> { at, needs }
    // Last automatic-trade decision at the fire line (why it fired / why not).
    this._lastSnipeGate = null;
    // Last cross-DEX ladder per pair: every venue's price for the SAME token and
    // which one is cheapest to buy / richest to sell. This is the reading the
    // dashboard shows as "buy here, sell there" — `_comboCache` only holds the
    // round trips that were actually quoted.
    this._ladderByPair = new Map(); // pairId -> { at, prices, buyVenue, sellVenue, skipped }
    // Budget-rotated scanning: each cycle spends only the quotes the Jupiter
    // pacing allows, so a tick is a completed REAL scan (a few combos) instead
    // of a multi-minute full sweep. Per-combo results are cached so the
    // dashboard still sees every pair, each row carrying its own freshness.
    this._comboCache = new Map();  // pairId -> Map(comboKey -> { combo, at })
    this._scanCursor = 0;          // rotation position in the breadth-first job list
    this._cexSkips = new Map();    // pairId -> why the DEX↔CEX row was skipped this cycle
    this._sweep = null;            // live full-sweep progress (POST /api/scan)
    this._scanJobsTotal = 0;
    this._lastProgressAt = 0;      // liveness: last completed combo quote
    this._lastCombosThisCycle = null; // combos the last cycle actually priced
    this._lastCycleMs = null;      // wall time of the last completed cycle
    this.executor = null; // created lazily (needs wallet)
    // ---- Per-pair trade size: USD is the source of truth ----
    // `pairAmounts` holds the size the operator set, in USD, clamped into the
    // [TRADE_SIZE_USD, MAX_TRADE_USD] band — the unit the cost model, the
    // executor and the Binance leg all speak, and the only one that means the
    // same thing for a SOL-quoted pair as for a USDT-quoted one. `pairAmountsSol`
    // is the SOL mirror the DEX leg needs (Jupiter is handed an amount), derived
    // on every price update by `_syncAmounts`, so $20 never silently becomes
    // $23 just because the SOL price moved. A legacy TRADE_AMOUNT_USD is
    // accepted once, here, then clamped: the band is authoritative.
    const cfgPrice = Number(config.solPriceUsd) > 0 ? Number(config.solPriceUsd) : 160;
    const bootUsd = this._clampUsd(Number(config.tradeAmountUsd) || Number(config.tradeSizeUsd) || DEFAULT_TRADE_SIZE_USD, cfgPrice);
    this.pairAmounts = new Map(config.pairs.map((p) => [p.id, bootUsd]));
    this.pairAmountsSol = new Map(config.pairs.map((p) => [p.id, Number((bootUsd / cfgPrice).toFixed(6))]));
    this.autoTrade = !!config.autoTrade; // live mode from AUTO_TRADE=1 in .env
    // Auto-sizing: when ON, every trade is sized at the wallet's affordable
    // amount (the wallet rule: ≤30% of the balance, minus the 0.03 SOL gas
    // reserve, capped at $5) instead of the per-pair stored size — the whole
    // usable balance goes to work and sizes follow the balance automatically.
    // Persisted in memory.json by the operator's toggle; AUTO_SIZING=1 is the
    // boot default.
    this.autoSize = this.memory.getMeta('autoSize', !!config.autoSize);
    // Wallet single-flight state: the last pick the auto-trade gate made (or the
    // reason it made none) and whether a pick is still resolving. Every auto
    // trade spends the SAME wallet, so exactly one pair may hold it at a time.
    this._autoPick = null;
    this._autoPickRunning = false;
    this._autoPickAlertAt = 0;
    // Cross-venue floors: env/config supply the defaults, an operator override
    // (POST /api/cex/floors) wins and survives restarts via memory.json — the
    // Render env vars on this deployment have repeatedly failed to take effect,
    // so the floors must be adjustable from a code path that does.
    this._cexFloors = this.memory.getMeta('cexFloors', null);
    // Wallet-spend percentage override (POST /api/sizing/wallet-pct). Like the
    // CEX floors it lives in memory.json: the env var only supplies the boot
    // value, and this is the path that works on a deployment whose dashboard env
    // edits never take effect. null = no override, fall back to env/default.
    // The env/default value is kept separately: clearing the override has to
    // restore it, and reading config.walletSpendPct after applying an override
    // would just read the override back.
    this._walletSpendPctBase = this.config.walletSpendPct;
    const savedSpend = this.memory.getMeta('walletSpendPct', null);
    const savedPct = Number(savedSpend);
    this._walletSpendPct = Number.isFinite(savedPct) && savedPct > 0
      ? Math.min(100, Math.max(1, savedPct))
      : null;
    if (this._walletSpendPct != null) this.config.walletSpendPct = this._walletSpendPct;
    // Jito tip override (POST /api/knobs). The tip is money per leg and the size
    // planner charges it, so it belongs on the same runtime path as the wallet
    // rule: memory.json survives a redeploy, env edits on this deployment do not.
    // `_jitoTipBase` keeps the boot value so clearing the override restores it
    // instead of pinning whatever the override last wrote.
    this._jitoTipBase = this.config.jitoTipLamports;
    // Number(null) is 0 and "0 lamports" is a LEGAL override, so the missing-meta
    // case has to be rejected before the numeric test. Without this every boot
    // pinned the tip to zero while reporting it as an operator setting.
    const savedTipRaw = this.memory.getMeta('jitoTipLamports', null);
    const savedTip = (savedTipRaw === null || savedTipRaw === undefined || savedTipRaw === '') ? NaN : Number(savedTipRaw);
    this._jitoTipLamports = Number.isFinite(savedTip) && savedTip >= 0 ? Math.round(savedTip) : null;
    if (this._jitoTipLamports != null) this.config.jitoTipLamports = this._jitoTipLamports;
    // Global profit-floor bar (POST /api/knobs). Applied as
    // max(pair floor, bar) in the auto-execution gate, so it can raise the bar
    // on every pair but never lower a pair's own floor — a typo must not arm
    // pairs that were deliberately gated above it.
    this._minProfitBarBase = this.config.autoMinNetBps ?? 0;
    const savedBarRaw = this.memory.getMeta('minProfitBar', null);
    const savedBar = (savedBarRaw === null || savedBarRaw === undefined || savedBarRaw === '') ? NaN : Number(savedBarRaw);
    this._minProfitBar = Number.isFinite(savedBar) && savedBar >= 0 ? Math.round(savedBar * 10) / 10 : null;
    if (this._minProfitBar != null) this.config.autoMinNetBps = this._minProfitBar;
    // Absolute profit floor (MIN_PROFIT_USD). Same treatment as the other knobs,
    // and here it matters: $0.05 on a $5 trade is 100 bps, so an env value that
    // looks like a dust filter silently overrules every per-pair bps floor.
    this._minProfitUsdBase = this.config.minProfitUsd;
    const savedUsdRaw = this.memory.getMeta('minProfitUsd', null);
    const savedUsd = (savedUsdRaw === null || savedUsdRaw === undefined || savedUsdRaw === '') ? NaN : Number(savedUsdRaw);
    this._minProfitUsd = Number.isFinite(savedUsd) && savedUsd >= 0 ? Math.round(savedUsd * 1e4) / 1e4 : null;
    if (this._minProfitUsd != null) this.config.minProfitUsd = this._minProfitUsd;
    // Per-trade dollar ceiling override (POST /api/knobs). The ceiling is the risk
    // limit the wallet rule is clamped to; at $5 the fixed ~10 bps of
    // priority+tip on a $5 notional is what swallows small spreads, and env edits
    // on this host do not take effect, so it has to be movable at runtime.
    this._walletMaxUsdBase = this.config.walletMaxUsd;
    const savedCapRaw = this.memory.getMeta('walletMaxUsd', null);
    const savedCap = (savedCapRaw === null || savedCapRaw === undefined || savedCapRaw === '') ? NaN : Number(savedCapRaw);
    this._walletMaxUsd = Number.isFinite(savedCap) && savedCap > 0 ? Math.round(savedCap * 100) / 100 : null;
    if (this._walletMaxUsd != null) this.config.walletMaxUsd = this._walletMaxUsd;
    // Trade notional override (POST /api/knobs). The scan QUOTES at this size and
    // the executor trades it, so raising only the per-pair amounts would leave
    // the board priced at the old size and the fee-drag numbers wrong.
    this._tradeAmountBase = this.config.tradeAmountUsd;
    const savedAmtRaw = this.memory.getMeta('tradeAmountUsd', null);
    const savedAmt = (savedAmtRaw === null || savedAmtRaw === undefined || savedAmtRaw === '') ? NaN : Number(savedAmtRaw);
    this._tradeAmountUsd = Number.isFinite(savedAmt) && savedAmt > 0 ? Math.round(savedAmt * 100) / 100 : null;
    // The value the per-pair sizes were last written from. Rebase only pairs still
    // sitting on it, so a hand-sized pair survives a notional change.
    this._tradeAmountApplied = Number(this.pairAmounts.get((this.config.pairs ?? [])[0]?.id));
    if (this._tradeAmountUsd != null) this._applyTradeAmount(this._tradeAmountUsd);
    // Signed-call health per venue (id -> { ok, blocked, error, at }). A venue
    // can have keys and a client and still refuse signed calls from this host's
    // region, so arming is gated on this, not on key presence alone.
    this._signingHealth = new Map();
    this._signingAt = 0;
    this.running = false;
    this._loopTimer = null;
    // Health → Telegram alerts: scan-cycle failures, hung-loop watchdog,
    // process-level errors. See _healthFail/_healthWatchdog below.
    this._health = { failing: new Map(), lastOkAt: 0, bootedAt: Date.now() };
    this._healthTimer = null;
    this._armProcessHealthHandlers();
    this.scanning = false;
    this._cycle = null; // live cycle telemetry for the dashboard: { startedAt, pair, pairsDone, pairsTotal }
    this.opportunities = []; // latest scan results, best first
    this.trades = []; // executed trade records
    this.stats = { scans: 0, apiCalls: 0, opportunitiesSeen: 0, tradesAttempted: 0, tradesSucceeded: 0, totalProfitUsd: 0 };
    this.startedAt = nowIso();
    // Execution guards: one trade at a time + per-pair cooldown after a
    // completed (landed-on-chain) trade.
    this._tradeLock = false;
    this._lastTradeAt = new Map(); // pairId -> ms of last completed trade
    // pairId -> { at, until, count, error }: pairs whose quotes are failing.
    // They back off instead of pinning the rotation (see _registerScanFailure).
    this._scanFailAt = new Map();
    // Auto-retirement evidence: pairId -> [{ at, grossBps, buy, sell }], the
    // best gross gap each ladder quoted. A pair whose BEST recorded gap still
    // cannot reach the gross its own floor needs (at the largest tradeable size)
    // is held out of the rotation and re-probed on a timer — see src/retire.js
    // and _refreshRetirement. This is scheduling, not switching a pair off: the
    // dashboard keeps the row, "Scan now" still prices everything, and a single
    // wide quote reinstates it.
    this._pairGross = new Map();
    this._retired = new Map();
    // Best CEX spread held back because Binance cannot fund that direction.
    this._cexBlocked = null;
    // Windowed protections (Freqtrade-style locks; see _applyProtections).
    // In-memory: recomputed from the ledger at boot, so a restart neither
    // resets nor fabricates them — the time window is the source of truth.
    this._globalLockUntil = 0;
    this._pairLocks = new Map(); // pairId -> { until, kind, ...detail }
    this._scanCount = 0;
    this._deepCursor = 0; // rotates deep-scan venue slices
    // Realized PnL: SOL balance delta measured across each executed trade.
    this.stats.realizedSol = 0;
    // Realized profit in USD (the truth) and the part of it assigned to the
    // member pool. These are the numbers the pool's books are built from, so
    // the pool's profit and the bot's profit are the SAME number.
    this.stats.realizedProfitUsd = 0;
    this.stats.assignedProfitUsd = 0;
    this._persistPath = process.env.TRADES_FILE ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'trades.json');
    this._loadPersist();
    // Seed the USD profit counters from what is already on disk. The pool's
    // books start from the ledger's OWN opening balance (so the assigned
    // profit and the ledger agree from the first second, even after a v1
    // migration), and the bot's realized profit is rebuilt from the stored
    // per-trade SOL deltas.
    if (this.pool) this.stats.assignedProfitUsd = Number(this.pool.data.profitUsd) || 0;
    if (!this.stats.realizedProfitUsd) {
      const px = this.solPriceUsd();
      const sum = (this.trades ?? []).reduce((s, t) => s + (Number(t?.realizedSol) || 0) * px, 0);
      if (Number.isFinite(sum) && sum !== 0) this.stats.realizedProfitUsd = Number(sum.toFixed(8));
    }
    // Recompute windowed protections from the ledger: locks survive restarts
    // (the rolling time window is the source of truth) but are never
    // fabricated — no ledger losses in window means no lock at boot.
    this._globalLockKind = null;
    // Re-apply dashboard protection overrides persisted from a previous run
    // (memory.json meta) so slider changes survive restarts.
    try { this._applyProtectionOverrides(this.memory.getMeta('protectionOverrides', null)); } catch { /* bad overrides must not break boot */ }
    this._applyProtections(null);
    // Restore per-pair locks too: re-evaluate each pair that has ledger history.
    try {
      for (const p of new Set(this.memory.ledger.map((e) => e.pair).filter(Boolean))) {
        if (this.getPair(p)) this._applyProtections(p);
      }
    } catch { /* protections must never break boot */ }
  }

  /** Ledger file. One ledger: every record here is a real, signed trade. */
  _activeLedgerPath() {
    return this._persistPath;
  }

  _loadPersist() {
    try {
      const j = JSON.parse(fs.readFileSync(this._activeLedgerPath(), 'utf8'));
      if (Array.isArray(j.trades) && j.trades.length) this.trades = j.trades;
      if (j.stats) {
        for (const k of Object.keys(this.stats)) {
          if (Number.isFinite(j.stats[k])) this.stats[k] = j.stats[k];
        }
      }
    } catch { /* first run or unreadable — start fresh */ }
  }

  _persist() {
    try {
      fs.writeFileSync(this._activeLedgerPath(), JSON.stringify(
        { savedAt: nowIso(), stats: this.stats, trades: this.trades.slice(0, 50) },
        null, 2,
      ));
    } catch { /* best effort */ }
  }

  async _measurePnl(record, solBefore) {
    if (solBefore === null || !this.executor) return;
    try {
      const solAfter = await this.executor.connection.getBalance(this.config.keypair.publicKey.toBase58());
      // Feed the balance the next trade sizes against: the picker must see the
      // wallet as it is AFTER this trade, not as it was when it was priced.
      this.noteWalletSol(Number(solAfter) / 1e9);
      record.realizedSol = (Number(solAfter) - Number(solBefore)) / 1e9;
      this.stats.realizedSol += record.realizedSol;
    } catch { /* best effort */ }
  }

  /** Cached wallet SOL balance (refreshed at most every 30s). */
  /**
   * Record a balance read made elsewhere (the /api/wallet/balance endpoint), so
   * the cached number every sizing path uses is the one the operator just saw
   * in the panel — an explicit refresh must not leave the bot's own view stale.
   */
  noteWalletSol(sol) {
    const v = Number(sol);
    if (!Number.isFinite(v) || v < 0) return;
    this._walletSolCache = v;
    this._walletSolAt = Date.now();
  }

  /**
   * Make sure the sizing panel has a balance to show.
   *
   * The panel is the one place that always displays it, and on a fresh boot —
   * including every deploy — nothing has sized a trade yet, so the cache is
   * empty and the panel would read "no balance known" on a perfectly readable
   * wallet. The server calls this per /api/state poll: it BLOCKS only for the
   * very first read (so the operator never sees an empty panel) and is
   * fire-and-forget afterwards, keeping the cached value current for free.
   */
  async warmWalletBalance({ awaitFirst = false } = {}) {
    if (!this.config.keypair) return null;
    if (this._walletSolCache != null && Date.now() - (this._walletSolAt ?? 0) < 30_000) return this._walletSolCache;
    const job = this._walletSol().catch(() => null); // a failed read keeps the last value
    return awaitFirst && this._walletSolCache == null ? job : null;
  }

  async _walletSol() {
    if (!this.config.keypair) return null;
    if (this._walletSolAt && Date.now() - this._walletSolAt < 30_000) return this._walletSolCache;
    // Single-flight: the dashboard polls, the scanner sizes every pair and the
    // sizing panel keeps the balance warm, and without this each of them would
    // spend its own RPC read on the same number.
    if (this._walletSolPending) return this._walletSolPending;
    const job = (async () => {
      try {
        await this.initExecutor();
        const lam = await this.executor.connection.getBalance(this.config.keypair.publicKey.toBase58());
        this._walletSolCache = lam / 1e9;
        this._walletSolAt = Date.now();
      } catch { /* keep previous cache */ }
      return this._walletSolCache ?? null;
    })();
    this._walletSolPending = job;
    try { return await job; } finally { if (this._walletSolPending === job) this._walletSolPending = null; }
  }

  /**
   * The gas reserve held back from every wallet-funded trade, in SOL at the
   * CURRENT price.
   *
   * It is a dollar number (GAS_RESERVE_USD, default $5) so it keeps meaning "keep
   * about this much SOL for fees" when SOL moves; a fixed SOL reserve silently
   * becomes a big share of a small wallet. GAS_RESERVE_SOL pins a literal SOL
   * amount instead and wins when set, for operators who want one.
   */
  _gasReserveSol(solPrice) {
    const pinned = Number(this.config?.gasReserveSol);
    if (Number.isFinite(pinned) && pinned > 0) return pinned;
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    const usd = Number(this.config?.gasReserveUsd);
    if (!Number.isFinite(usd) || usd < 0 || !(px > 0)) return WALLET_GAS_RESERVE_SOL;
    return Number((usd / px).toFixed(9));
  }

  /**
   * The wallet rule, as a number: the most USD one SOL-quoted trade may spend —
   * half the SOL balance after the gas reserve, but never more than
   * `WALLET_MAX_USD` ($5). Shared by the per-trade clamp, the planner's ceiling
   * and the operator-facing reasons below. Returns null when the balance is
   * unknown, so callers can tell "no limit" from "$0".
   */
  _walletAffordableUsd(sol, solPrice) {
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    // Number(null) === 0 — without this guard an UNKNOWN balance would look
    // like an empty wallet ("funds $0 per trade" on a perfectly funded one),
    // and auto-size would see 0 instead of falling back to stored sizes.
    if (sol == null || sol === '') return null;
    const bal = Number(sol);
    if (!Number.isFinite(bal) || !(px > 0)) return null;
    const reserve = this._gasReserveSol(px);
    // The fraction scales with the balance; the $5 ceiling does not — a funded
    // wallet must not be able to put more than the risk limit into one trade.
    return Math.min(Math.max(0, bal - reserve) * px * this.walletFraction(), this.walletMaxUsd());
  }

  /**
   * Wallet-funded single-flight picker: WHICH pair may spend the wallet now.
   *
   * The scan already sizes every row to what the wallet can afford, but two
   * things can still go wrong at fire time: the balance may have moved since
   * the row was priced (a trade that just landed has not returned its quote
   * yet), and several pairs clear their floor in the same cycle. This gate
   * re-reads the balance, keeps only the ready rows whose size still fits it,
   * and returns the best of those — one pair, one trade, one wallet.
   *
   * Returns { row, sizeUsd, affordableUsd, fits, reason }. `row` is null with a
   * human `reason` when no pair may fire, so "why is it not trading?" has an
   * answer in dollars instead of silence.
   */
  async _pickWalletTrade(ready, solPrice) {
    if (this._tradeLock) return { row: null, reason: 'wallet busy — a trade is still settling' };
    if (!Array.isArray(ready) || !ready.length) return { row: null, reason: 'no pair cleared its floor' };
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    const band = this.sizeBand(px);
    const sizeOf = (o) => Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd);
    // Fresh at FIRE time, not scan time: the previous trade may be mid-flight
    // and its quote asset may not be back in the wallet yet.
    let sol = this._walletSolCache;
    if (sol == null || Date.now() - (this._walletSolAt ?? 0) > 15_000) {
      sol = await this._walletSol().catch(() => null);
    }
    const affordable = this._walletAffordableUsd(sol, px);
    if (affordable == null) {
      // Balance unknown: trade the operator's configured size rather than
      // inventing a wallet limit that may not exist.
      const row = ready[0];
      return { row, sizeUsd: sizeOf(row), affordableUsd: null, fits: ready.length, reason: null };
    }
    const fits = ready.filter((o) => {
      const size = sizeOf(o);
      return Number.isFinite(size) && size > 0 && size <= affordable + 1e-9;
    });
    if (!fits.length) {
      const sizes = ready.map(sizeOf).filter((n) => Number.isFinite(n) && n > 0);
      const smallest = sizes.length ? Math.min(...sizes) : null;
      return {
        row: null,
        affordableUsd: affordable,
        fits: 0,
        reason: `no ready row fits the wallet's $${affordable.toFixed(2)} per-trade limit`
          + (smallest != null ? ` (smallest ready is $${smallest.toFixed(2)})` : '')
          + `, band floor $${band.minUsd.toFixed(2)}`,
      };
    }
    // Best edge among the rows this wallet can actually pay for; the USD profit
    // breaks ties so two identical-bps rows do not flap between cycles.
    fits.sort((a, b) => (Number(b.netBps) - Number(a.netBps))
      || (Number(b.profitUsd ?? 0) - Number(a.profitUsd ?? 0)));
    return { row: fits[0], sizeUsd: sizeOf(fits[0]), affordableUsd: affordable, fits: fits.length, reason: null };
  }

  /**
   * Record one price point per token for the dashboard's signal chart.
   * Called once per scan cycle, right after the batched price fetch, so the
   * series is exactly "what the scan saw", not a separate feed that could
   * disagree with the numbers the board quotes.
   */
  _recordPriceSeries(prices) {
    const t = Date.now();
    const byMint = new Map(Object.entries(MINTS).map(([sym, mint]) => [mint, sym]));
    for (const [mint, usd] of Object.entries(prices || {})) {
      const symbol = byMint.get(mint);
      const px = Number(usd);
      if (!symbol || !(px > 0)) continue;
      let series = this._priceSeries.get(symbol);
      if (!series) {
        series = { symbol, points: [] };
        this._priceSeries.set(symbol, series);
      }
      series.points.push({ t, usd: px });
      if (series.points.length > this._priceSeriesMax) {
        series.points.splice(0, series.points.length - this._priceSeriesMax);
      }
    }
  }

  /**
   * Fraction of the SOL balance one trade may spend: WALLET_SPEND_PCT / 100,
   * clamped to 1–100%, falling back to 30%. Every sizing path reads this method,
   * never a constant, so changing the env var moves the rule everywhere at once.
   */
  walletFraction() {
    const pct = Number(this._walletSpendPct ?? this.config?.walletSpendPct);
    if (Number.isFinite(pct) && pct > 0) return Math.min(100, Math.max(1, pct)) / 100;
    return DEFAULT_WALLET_MAX_FRACTION;
  }

  /** Where the fraction came from: 'operator' (dashboard), 'env', or 'default'. */
  walletSpendPctSource() {
    if (this._walletSpendPct != null) return 'operator';
    return this.config?.walletSpendPctSource === 'env' ? 'env' : 'default';
  }

  /**
   * Set the wallet-spend percentage at runtime (1–100), or clear the override
   * with null/''/undefined. Persisted in memory.json so it survives a redeploy,
   * and returned with the numbers the next size will use so the caller can show
   * the effect instead of assuming the write landed.
   */
  setWalletSpendPct(pct) {
    if (pct === null || pct === undefined || pct === '') {
      this._walletSpendPct = null;
      if (this._walletSpendPctBase != null) this.config.walletSpendPct = this._walletSpendPctBase;
      this.memory.setMeta('walletSpendPct', null);
      this._resyncAmounts();
      const cleared = this.walletSpendView();
      this.emit({ type: 'wallet-spend', ...cleared });
      return cleared;
    }
    const v = Number(pct);
    if (!Number.isFinite(v) || v < 1 || v > 100) {
      throw new Error('pct must be a number between 1 and 100 (or null to clear)');
    }
    this._walletSpendPct = Math.round(v * 10) / 10;
    this.config.walletSpendPct = this._walletSpendPct;
    this.memory.setMeta('walletSpendPct', this._walletSpendPct);
    this._resyncAmounts();
    const view = this.walletSpendView();
    this.emit({ type: 'wallet-spend', ...view });
    return view;
  }

  /** The per-trade dollar ceiling the wallet rule is clamped to (WALLET_MAX_USD). */
  walletMaxUsd() {
    const v = Number(this._walletMaxUsd ?? this.config?.walletMaxUsd);
    if (Number.isFinite(v) && v > 0) return Math.min(50_000, Math.max(1, v));
    return WALLET_MAX_USD;
  }

  /** Where the ceiling came from: 'operator' (dashboard), 'env', or 'default'. */
  walletMaxUsdSource() {
    if (this._walletMaxUsd != null) return 'operator';
    return this.config?.walletMaxUsdSource === 'env' ? 'env' : 'default';
  }

  /**
   * Set the per-trade ceiling in USD (1–50,000), or clear the override with null.
   * Reports the size the next wallet-funded trade would use and the fixed-cost
   * drag at that size, because removing that drag is the whole reason to move it.
   */
  setWalletMaxUsd(usd) {
    if (usd === null || usd === undefined || usd === '') {
      this._walletMaxUsd = null;
      if (this._walletMaxUsdBase != null) this.config.walletMaxUsd = this._walletMaxUsdBase;
      this.memory.setMeta('walletMaxUsd', null);
      this._resyncAmounts();
      const cleared = this.walletMaxUsdView();
      this.emit({ type: 'wallet-max', ...cleared });
      return cleared;
    }
    const v = Number(usd);
    if (!Number.isFinite(v) || v < 1 || v > 50_000) {
      throw new Error('walletMaxUsd must be a number between 1 and 50000 (or null to clear)');
    }
    this._walletMaxUsd = Math.round(v * 100) / 100;
    this.config.walletMaxUsd = this._walletMaxUsd;
    this.memory.setMeta('walletMaxUsd', this._walletMaxUsd);
    this._resyncAmounts();
    const view = this.walletMaxUsdView();
    this.emit({ type: 'wallet-max', ...view });
    return view;
  }

  /** The ceiling as the dashboard reads it, with the fixed-cost drag it implies. */
  walletMaxUsdView() {
    const px = this.solPriceUsd();
    const ceiling = this.walletMaxUsd();
    const affordable = this._walletAffordableUsd(this._walletSolCache, px);
    const sizeUsd = Number(Math.min(ceiling, affordable ?? ceiling).toFixed(2));
    const tip = this.config.jitoEnabled === false ? 0 : Number(this.config.jitoTipLamports ?? 0);
    const prio = Number(this.config.estPriorityFeeLamports ?? 30_000);
    const fixedUsd = ((prio + tip) / 1e9) * 2 * px;
    return {
      walletMaxUsd: Number(ceiling.toFixed(2)),
      walletMaxUsdSource: this.walletMaxUsdSource(),
      // What the next wallet-funded trade would actually spend, and the per-leg
      // fixed cost it pays expressed in bps of that size.
      sizeUsd,
      affordableUsd: affordable == null ? null : Number(affordable.toFixed(4)),
      fixedCostBps: sizeUsd > 0 ? Number(((fixedUsd / sizeUsd) * 10_000).toFixed(1)) : null,
    };
  }

  /** The configured trade notional in USD (TRADE_AMOUNT_USD / TRADE_SIZE_USD). */
  tradeAmountUsd() {
    const v = Number(this._tradeAmountUsd ?? this.config?.tradeAmountUsd);
    if (Number.isFinite(v) && v > 0) return Math.min(50_000, Math.max(1, v));
    return Number(this.config?.tradeSizeUsd) || 5;
  }

  /** Where the notional came from: 'operator' (dashboard), 'env', or 'default'. */
  tradeAmountUsdSource() {
    if (this._tradeAmountUsd != null) return 'operator';
    return this.config?.tradeAmountUsdSource === 'env' ? 'env' : 'default';
  }

  /**
   * Re-derive the stored per-pair sizes after the BAND moved (spend pct or
   * ceiling changed). Without this a notional applied while the band was narrow
   * stays clamped in `pairAmounts` for ever, and widening the band appears to do
   * nothing to the size a trade actually uses.
   */
  _resyncAmounts() {
    if (this._tradeAmountUsd == null || !this.pairAmounts) return;
    try { this._applyTradeAmount(this._tradeAmountUsd); } catch { /* best effort */ }
  }

  /**
   * Apply a notional to the scan AND to the stored per-pair sizes. `prev` is the
   * size the pairs were last set from: only pairs still sitting on it are
   * rebased, so a pair an operator tuned individually is never overwritten.
   */
  _applyTradeAmount(usd) {
    this.config.tradeAmountUsd = usd;
    const band = this.sizeBand();
    const target = Number(Math.min(Math.max(usd, band.minUsd), band.maxUsd).toFixed(2));
    const was = Number(this._tradeAmountApplied);
    for (const p of this.config.pairs ?? []) {
      const cur = Number(this.pairAmounts.get(p.id));
      if (!Number.isFinite(cur)) continue;
      // Only pairs still on the last applied target are rebased. Comparing to the
      // TARGET (not the requested notional) matters: a clamped request stores the
      // clamped size, and comparing to the request would then look "pinned".
      if (Number.isFinite(was) && Math.abs(cur - was) > 1e-9) continue;
      this.pairAmounts.set(p.id, target);
    }
    this._tradeAmountApplied = target;
    this._syncAmounts(this.solPriceUsd());
    return this.tradeAmountView();
  }

  /**
   * Set the trade notional at runtime (1–50,000 USD), or clear with null. The
   * band still clamps it: asking for more than the wallet rule allows reports
   * `clamped: true` with the size that will actually trade.
   */
  setTradeAmountUsd(usd) {
    if (usd === null || usd === undefined || usd === '') {
      this._tradeAmountUsd = null;
      this.memory.setMeta('tradeAmountUsd', null);
      const base = this._tradeAmountBase != null ? this._tradeAmountBase : (Number(this.config.tradeSizeUsd) || 5);
      const cleared = this._applyTradeAmount(base);
      this.emit({ type: 'trade-amount', ...cleared });
      return cleared;
    }
    const v = Number(usd);
    if (!Number.isFinite(v) || v < 1 || v > 50_000) {
      throw new Error('tradeAmountUsd must be a number between 1 and 50000 (or null to clear)');
    }
    this._tradeAmountUsd = Math.round(v * 100) / 100;
    this.memory.setMeta('tradeAmountUsd', this._tradeAmountUsd);
    const view = this._applyTradeAmount(this._tradeAmountUsd);
    this.emit({ type: 'trade-amount', ...view });
    return view;
  }

  /** The notional as the dashboard reads it: clamped size plus the fee drag. */
  tradeAmountView() {
    const px = this.solPriceUsd();
    const band = this.sizeBand(px);
    const want = this.tradeAmountUsd();
    const sizeUsd = Number(Math.min(Math.max(want, band.minUsd), band.maxUsd).toFixed(2));
    const tip = this.config.jitoEnabled === false ? 0 : Number(this.config.jitoTipLamports ?? 0);
    const prio = Number(this.config.estPriorityFeeLamports ?? 30_000);
    const fixedUsd = ((prio + tip) / 1e9) * 2 * px;
    return {
      tradeAmountUsd: Number(want.toFixed(2)),
      tradeAmountUsdSource: this.tradeAmountUsdSource(),
      sizeUsd,
      bandMinUsd: Number(band.minUsd.toFixed(2)),
      bandMaxUsd: Number(band.maxUsd.toFixed(2)),
      // True when the band, not the request, decided the size — the wallet rule
      // or the tradeSizeUsd+10 cap. Visible so a request never looks applied.
      clamped: Math.abs(sizeUsd - want) > 1e-9,
      fixedCostBps: sizeUsd > 0 ? Number(((fixedUsd / sizeUsd) * 10_000).toFixed(1)) : null,
    };
  }

  /** The knob as the dashboard reads it: value, source, and what it funds now. */
  walletSpendView() {
    const fraction = this.walletFraction();
    const affordable = this._walletAffordableUsd(this._walletSolCache, this.solPriceUsd());
    return {
      spendPct: Math.round(fraction * 1000) / 10,
      spendPctSource: this.walletSpendPctSource(),
      maxFraction: fraction,
      affordableUsd: affordable == null ? null : Number(affordable.toFixed(4)),
      maxUsd: Number(Math.min(this.walletMaxUsd(), affordable ?? this.walletMaxUsd()).toFixed(2)),
      ceilingUsd: this.walletMaxUsd(),
      ceilingSource: this.walletMaxUsdSource(),
    };
  }

  /** Where the Jito tip came from: 'operator' (dashboard), 'env', or 'default'. */
  jitoTipSource() {
    if (this._jitoTipLamports != null) return 'operator';
    return this._jitoTipBase != null ? 'env' : 'default';
  }

  /**
   * The Jito tip as the dashboard reads it. `jitoTipEffectiveLamports` is what
   * the fee math actually charges: JITO disabled means zero, whatever the knob
   * says, and showing that is better than a knob that looks live and does nothing.
   */
  jitoTipView() {
    const enabled = this.config.jitoEnabled !== false;
    const lamports = Math.max(0, Math.round(Number(this.config.jitoTipLamports ?? 1_000)));
    return {
      jitoTipLamports: lamports,
      jitoTipSol: Number((lamports / 1e9).toFixed(9)),
      jitoTipSource: this.jitoTipSource(),
      jitoTipEffectiveLamports: enabled ? lamports : 0,
      jitoEnabled: enabled,
    };
  }

  /**
   * Set the per-leg Jito tip at runtime (0–1,000,000 lamports), or clear the
   * override with null/''/undefined. Persisted in memory.json and applied to the
   * live executor as well, because it holds its own copy used at build time.
   */
  setJitoTipLamports(lamports) {
    if (lamports === null || lamports === undefined || lamports === '') {
      this._jitoTipLamports = null;
      if (this._jitoTipBase != null) this.config.jitoTipLamports = this._jitoTipBase;
      if (this.executor && this._jitoTipBase != null) this.executor.jitoTipLamports = this._jitoTipBase;
      this.memory.setMeta('jitoTipLamports', null);
      const cleared = this.jitoTipView();
      this.emit({ type: 'jito-tip', ...cleared });
      return cleared;
    }
    const v = Number(lamports);
    if (!Number.isFinite(v) || v < 0 || v > 1_000_000) {
      throw new Error('tip must be 0–1,000,000 lamports (0 to 0.001 SOL) — or null to clear');
    }
    this._jitoTipLamports = Math.round(v);
    this.config.jitoTipLamports = this._jitoTipLamports;
    if (this.executor) this.executor.jitoTipLamports = this._jitoTipLamports;
    this.memory.setMeta('jitoTipLamports', this._jitoTipLamports);
    const view = this.jitoTipView();
    this.emit({ type: 'jito-tip', ...view });
    return view;
  }

  /**
   * The global profit floor as the dashboard reads it. It is the auto-execution
   * BAR (max with each pair's own floor), not a replacement for the per-pair
   * values, so `pairsRaised` says how many enabled pairs it actually moves.
   */
  minProfitFloorView() {
    const raw = this._minProfitBar ?? this.config.autoMinNetBps ?? 0;
    const bar = Number.isFinite(Number(raw)) ? Number(raw) : 0;
    let enabled = 0;
    let raised = 0;
    for (const p of this.config.pairs ?? []) {
      if (!this.enabledPairs.has(p.id)) continue;
      enabled++;
      const own = Number(p._adaptiveMinBps ?? p.minProfitBps ?? this.config.minProfitBps ?? 0);
      if (Number.isFinite(own) && own < bar) raised++;
    }
    return {
      minProfitBps: Math.round(bar * 10) / 10,
      minProfitBpsSource: this._minProfitBar != null ? 'operator'
        : (Number(this.config.autoMinNetBps) > 0 ? 'env' : 'config'),
      // The floor the pairs were built with, so the card can show that the bar
      // sits on top of it rather than pretending to be the same number.
      pairFloorBps: Number(this.config.minProfitBps ?? 0),
      pairsRaised: raised,
      pairsEnabled: enabled,
    };
  }

  /**
   * Set the global profit-floor bar in bps, or clear it with null/''/undefined.
   * Raises the auto-execution bar for every pair; never lowers a pair's own
   * floor. Persisted in memory.json like the other runtime knobs.
   */
  setMinProfitBps(bps) {
    if (bps === null || bps === undefined || bps === '') {
      this._minProfitBar = null;
      this.config.autoMinNetBps = this._minProfitBarBase ?? 0;
      this.memory.setMeta('minProfitBar', null);
      const cleared = this.minProfitFloorView();
      this.emit({ type: 'min-profit-floor', ...cleared });
      return cleared;
    }
    const v = Number(bps);
    if (!Number.isFinite(v) || v < 0 || v > 10_000) {
      throw new Error('minProfitBps must be a number between 0 and 10000 (or null to clear)');
    }
    this._minProfitBar = Math.round(v * 10) / 10;
    this.config.autoMinNetBps = this._minProfitBar;
    this.memory.setMeta('minProfitBar', this._minProfitBar);
    const view = this.minProfitFloorView();
    this.emit({ type: 'min-profit-floor', ...view });
    return view;
  }

  /** Where the absolute (USD) profit floor came from. */
  minProfitUsdSource() {
    if (this._minProfitUsd != null) return 'operator';
    return this.config?.minProfitUsdSource === 'env' ? 'env' : 'default';
  }

  /**
   * The absolute profit floor as the dashboard reads it. `minProfitUsdBpsAtSize`
   * is the point of showing it at all: a dollar floor divided by the notional is
   * a bps floor, and at $5 it is 100 bps for $0.05 — three times the per-pair
   * floors, which is why the board can look empty while the bps floors are easy.
   */
  minProfitUsdView() {
    const usd = Number(this.config.minProfitUsd ?? 0.01);
    const size = Number(this.config.tradeAmountUsd ?? 0);
    return {
      minProfitUsd: Number.isFinite(usd) ? Number(usd.toFixed(4)) : 0,
      minProfitUsdSource: this.minProfitUsdSource(),
      tradeSizeUsd: Number.isFinite(size) ? size : 0,
      minProfitUsdBpsAtSize: Number.isFinite(usd) && size > 0
        ? Number(((usd / size) * 10_000).toFixed(1))
        : null,
    };
  }

  /**
   * Set the absolute profit floor in USD (0–1000), or clear the override with
   * null/''/undefined to restore the env/default. Persisted in memory.json.
   */
  setMinProfitUsd(usd) {
    if (usd === null || usd === undefined || usd === '') {
      this._minProfitUsd = null;
      if (this._minProfitUsdBase != null) this.config.minProfitUsd = this._minProfitUsdBase;
      this.memory.setMeta('minProfitUsd', null);
      const cleared = this.minProfitUsdView();
      this.emit({ type: 'min-profit-usd', ...cleared });
      return cleared;
    }
    const v = Number(usd);
    if (!Number.isFinite(v) || v < 0 || v > 1_000) {
      throw new Error('minProfitUsd must be a number between 0 and 1000 (or null to clear)');
    }
    this._minProfitUsd = Math.round(v * 1e4) / 1e4;
    this.config.minProfitUsd = this._minProfitUsd;
    this.memory.setMeta('minProfitUsd', this._minProfitUsd);
    const view = this.minProfitUsdView();
    this.emit({ type: 'min-profit-usd', ...view });
    return view;
  }

  /** The live SOL price this process is working from, or the configured fallback. */
  solPriceUsd() {
    const px = Number(this._lastPrices?.[MINTS.SOL]);
    if (px > 0) return px;
    const cfg = Number(this.config.solPriceUsd);
    return cfg > 0 ? cfg : FALLBACK_SOL_USD;
  }

  /**
   * The [min, max] per-trade notional band in USD, plus both bounds in SOL at
   * this price. EVERY size the bot trades or suggests is clamped into this band,
   * so "$20 per trade, $100 cap" holds for memes (SOL-quoted) and for
   * USDT-quoted pairs alike, and for both legs of a DEX↔CEX round trip. The SOL
   * bounds are a mirror for the DEX leg and for displays, never the truth.
   * TRADE_SIZE_USD / MAX_TRADE_USD move the band without a code change.
   */
  sizeBand(solPrice) {
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    // The wallet balance was never passed, and `sizeBandUsd` defaulted the
    // missing value to 0 — so `maxUsd` was 0 on every deployment and every pair
    // clamped to a $0 notional, funded or not. Null means "balance unknown",
    // which the helper now treats as "no wallet cap" instead of "no money".
    const sol = Number.isFinite(Number(this._walletSolCache)) ? Number(this._walletSolCache) : null;
    const band = sizeBandUsd({
      tradeSizeUsd: this.config.tradeSizeUsd ?? DEFAULT_TRADE_SIZE_USD,
      maxTradeUsd: this.config.maxTradeUsd,
      solPriceUsd: px,
      walletUsd: sol == null ? null : sol * px,
      walletFraction: this.walletFraction(),
    });
    // Auto-size raises the ceiling to what the wallet can actually fund, so
    // the configured MAX_TRADE_USD cap never strands the balance. Every
    // clamp, ladder, slider and CEX floor reads its bounds from here, so this
    // one override is what lets a trade use the whole usable amount.
    if (this.autoSize) {
      const auto = this._autoSizeUsd(px);
      if (auto != null && auto > band.maxUsd) {
        return { ...band, maxUsd: auto, maxSol: Number((auto / px).toFixed(6)) };
      }
    }
    return band;
  }

  /**
   * The whole per-trade amount the wallet rule allows: 30% of the balance
   * minus the 0.03 SOL gas reserve, capped at $5, in USD. Null when the balance
   * is unknown, so callers fall back to the stored per-pair size instead of
   * guessing.
   */
  _autoSizeUsd(px) {
    const sol = Number.isFinite(Number(this._walletSolCache)) ? Number(this._walletSolCache) : null;
    const affordable = this._walletAffordableUsd(sol, px);
    return affordable == null ? null : Number(affordable.toFixed(2));
  }

  /** Clamp a USD notional into the USD size band. The band is defined in USD,
   *  so this clamp is exact at any SOL price. */
  _clampUsd(wantUsd, solPrice) {
    const band = this.sizeBand(solPrice);
    const want = Number(wantUsd);
    if (!Number.isFinite(want) || !(want > 0)) return band.minUsd;
    return Number(Math.min(Math.max(want, band.minUsd), band.maxUsd).toFixed(2));
  }

  /** Back-compat alias: several callers still speak "clamp the notional". */
  _clampToBand(wantUsd, solPrice) {
    return this._clampUsd(wantUsd, solPrice);
  }

  /** Clamp a SOL amount by converting it to USD, clamping, and converting back.
   *  Kept for callers that speak SOL (the dashboard's quote-asset control, the
   *  legacy boot path) so they can never leave the bot holding an untradable size. */
  _clampSol(sol, solPrice) {
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    const want = Number(sol);
    if (!Number.isFinite(want) || !(want > 0)) return this.sizeBand(px).minSol;
    return Number((this._clampUsd(want * px, px) / px).toFixed(6));
  }

  /** The size this pair trades, in USD. This is the operator's number, clamped
   *  into the band — no price conversion is involved, so it is stable. */
  sizeUsdFor(pairId, solPrice) {
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    // Auto-size: the size IS the wallet-rule amount, for every pair, so the
    // scan, the CEX leg, the thresholds and the dashboard all quote the same
    // number the executor will actually spend.
    if (this.autoSize) {
      const auto = this._autoSizeUsd(px);
      if (auto != null && auto > 0) return auto;
    }
    const usd = Number(this.pairAmounts?.get(pairId));
    if (!(usd > 0)) return this._clampUsd(this.config.tradeAmountUsd || this.config.tradeSizeUsd, px);
    return this._clampUsd(usd, px);
  }
  /** The per-pair minimum trade size in USD (0 = no minimum, the default for
   *  pairs without one). A pair with a floor never trades below it: rungs below
   *  the floor are unusable (the scanner skips them), and `setPairAmount`
   *  refuses the request instead of storing it. `sizeFloorUsd` on the pair
   *  record feeds this; 0 falls back to the band floor.
   */
  pairFloorUsd(pair) {
    return pair ? (Number(pair.sizeFloorUsd) || 0) : 0;
  }

  /**
   * The CEX floor, in USD: the exact size the CEX leg runs at every CEX trade
   * ($5 — the same cap the wallet rule puts on the DEX leg). Overrides the
   * shared USD band and the SOL price, so a pinned $5 floor never becomes $5.75
   * when SOL drifts. 0 = fall back to the pair's USD size (`sizeUsdFor`).
   */
  binanceCexTradeSizeUsd(config) {
    return config.cexTradeSizeUsd > 0 ? config.cexTradeSizeUsd : 0;
  }

  /**
   * The USD size the CEX leg actually trades at (the pinned CEX floor, or the
   * pair's USD size when no CEX floor is pinned). Shared by the funding checks,
   * the preflight and the auto-picker so every number agrees with the order.
   */
  cexFloorUsd(o, solPrice) {
    const floor = this.binanceCexTradeSizeUsd(this.config);
    return floor > 0 ? floor : this.sizeUsdFor(o.pair, solPrice);
  }

  /**
   * One line for the boot log: what a trade may spend on each leg.
   *
   * A deployed process is usually inspected through its logs first, and "which
   * cap is this instance actually running with?" used to be answerable only by
   * reading .env and the wallet by hand. Every number here is the one the
   * executor and the Binance order path read, not a restatement of the docs:
   * the band (USD), the wallet rule and its hard ceiling, the pinned CEX
   * notional, and whether auto-size is currently on.
   */
  tradeCapsLine() {
    const band = this.sizeBand();
    const pct = Math.round(this.walletFraction() * 100);
    const cex = Number(this.binance?.cexTradeSizeUsd) > 0 ? Number(this.binance.cexTradeSizeUsd) : null;
    const usdTxt = (n) => `$${Number(n).toFixed(2)}`;
    // Keep the startup message in the reserve's configured unit. A USD reserve
    // converts to a different SOL amount as the market price changes, so a
    // boot-time SOL conversion becomes stale after the first price sync.
    const pinnedReserveSol = Number(this.config?.gasReserveSol);
    const reserveUsd = Number(this.config?.gasReserveUsd);
    const reserveText = Number.isFinite(pinnedReserveSol) && pinnedReserveSol > 0
      ? `${pinnedReserveSol.toFixed(6)} SOL`
      : Number.isFinite(reserveUsd) && reserveUsd >= 0
        ? `${usdTxt(reserveUsd)} USD`
        : `${this._gasReserveSol(this.solPriceUsd()).toFixed(6)} SOL`;
    return 'Trade caps: '
      + `band ${usdTxt(band.minUsd)}–${usdTxt(band.maxUsd)} · `
      + `DEX leg ≤ ${usdTxt(this.walletMaxUsd())} (${pct}% of SOL balance − ${reserveText} reserve) · `
      + `CEX leg ${cex ? `${usdTxt(cex)} per order (CEX_TRADE_SIZE_USD)` : 'band size (no CEX_TRADE_SIZE_USD pin)'} · `
      + `auto-size ${this.autoSize ? 'ON' : 'OFF'}`;
  }

  /**
   * Restate every pair's USD size in SOL at this price. Called whenever a price
   * arrives (scan cycle) and by the setters, so the SOL mirror the DEX leg is
   * handed never disagrees with the dollar figure the operator sees.
   */
  _syncAmounts(solPrice) {
    if (!(Number(solPrice) > 0) || !this.pairAmounts) return;
    let changed = false;
    for (const p of this.config.pairs) {
      const sol = Number((this.sizeUsdFor(p.id, solPrice) / solPrice).toFixed(6));
      if (this.pairAmountsSol.get(p.id) !== sol) { this.pairAmountsSol.set(p.id, sol); changed = true; }
    }
    if (changed) {
      this.emit({
        type: 'amounts-changed',
        amounts: Object.fromEntries(this.pairAmounts),
        amountsSol: Object.fromEntries(this.pairAmountsSol),
      });
    }
  }

  /**
   * The USD ladder a size plan may walk: the band's floor, midpoint and cap,
   * plus any configured rungs that fall inside the band. Rungs outside it are
   * dropped rather than merely penalised — a plan must never suggest a size the
   * bot is not allowed to trade.
   */
  _bandLadder(explicit, solPrice) {
    const band = this.sizeBand(solPrice);
    const configured = explicit?.length ? explicit : (this.config.planLadderUsd ?? []);
    const inside = configured.filter((n) => n >= band.minUsd - 1e-9 && n <= band.maxUsd + 1e-9);
    return [...new Set([band.minUsd, (band.minUsd + band.maxUsd) / 2, band.maxUsd, ...inside])]
      .map((n) => Number(n.toFixed(2)))
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
  }

  /**
   * Restate a size plan in the pair's quote asset — the unit the operator
   * reads. The bps fields stay on the plan (the cost model uses them); every
   * number a human sees comes from here: sizes, the suggested profit, the
   * break-even size, and each ladder rung's P&L.
   */
  _planInQuote(plan) {
    if (!plan) return null;
    const quote = plan.quote ?? 'USDT';
    const px = Number(plan.solPriceUsd) > 0 ? Number(plan.solPriceUsd) : this.solPriceUsd();
    const toQ = (usd) => (usd == null || !Number.isFinite(Number(usd)) ? null : Number(usdToQuote(usd, quote, px).toFixed(quote === 'SOL' ? 8 : 4)));
    const fmtQ = (usd, opts) => (usd == null || !Number.isFinite(Number(usd)) ? '—' : fmtQuote(usdToQuote(usd, quote, px), quote, opts));
    const band = this.sizeBand(px);
    return {
      quote,
      sizeBandSol: { min: band.minSol, max: band.maxSol },
      sizeBandQuote: { min: toQ(band.minUsd), max: toQ(band.maxUsd) },
      currentSizeQuote: toQ(plan.currentSizeUsd),
      capQuote: toQ(plan.capUsd),
      breakEvenQuote: toQ(plan.breakEvenUsd),
      maxViableQuote: toQ(plan.maxViableUsd),
      suggested: plan.suggested ? {
        sizeQuote: toQ(plan.suggested.sizeUsd),
        profitQuote: edgeInQuote(plan.suggested.netBps, plan.suggested.sizeUsd, quote, px),
        profitText: fmtQuote(edgeInQuote(plan.suggested.netBps, plan.suggested.sizeUsd, quote, px), quote, { sign: true }),
        netBps: plan.suggested.netBps,
      } : null,
      best: plan.best ? {
        sizeQuote: toQ(plan.best.sizeUsd),
        profitQuote: edgeInQuote(plan.best.netBps, plan.best.sizeUsd, quote, px),
        profitText: fmtQuote(edgeInQuote(plan.best.netBps, plan.best.sizeUsd, quote, px), quote, { sign: true }),
      } : null,
      floorQuote: plan.floorBps == null ? null : edgeInQuote(plan.floorBps, plan.currentSizeUsd ?? band.minUsd, quote, px),
      rungs: (plan.rungs ?? []).map((r) => ({
        sizeUsd: r.sizeUsd,
        sizeQuote: toQ(r.sizeUsd),
        netBps: r.netBps,
        grossBps: r.grossBps,
        costBps: r.costBps,
        costQuote: edgeInQuote(r.costBps ?? 0, r.sizeUsd, quote, px),
        grossQuote: edgeInQuote(r.grossBps, r.sizeUsd, quote, px),
        profitQuote: edgeInQuote(r.netBps, r.sizeUsd, quote, px),
        profitText: fmtQuote(edgeInQuote(r.netBps, r.sizeUsd, quote, px), quote, { sign: true }),
      })),
      // Plain data only: this object is serialized into /api/state, so it must
      // never hold a function or a reference back to the bot.
    };
  }

  /**
   * The $1 ORDER PLAN: what a single dollar of notional buys on the buy venue,
   * and what that position is worth on the sell venue — the numbers Telegram
   * prints, produced by the same helper the dashboard reads, so the column and
   * the alert can never disagree.
   *
   * This was CALLED from nine places but never defined anywhere. It stayed
   * invisible because `Array.prototype.map` does not invoke the callback on an
   * empty list, and the opportunity board was always empty — so the missing
   * method only surfaced once the scanner started producing rows, at which
   * point `snapshot()` threw `this._dollarPlan is not a function` and the whole
   * /api/state endpoint returned an error instead of state.
   */
  _dollarPlan(o = {}, targetUsd = 1) {
    const pair = this.config.pairs.find((p) => p.id === o.pair) ?? {};
    const base = o.base ?? pair.base ?? String(o.pair || '').split('/')[0];
    const quote = o.quote ?? quoteAsset(pair);
    const px = this.solPriceUsd();
    const sizeUsd = Number(o.sizeUsd ?? this.sizeUsdFor(o.pair, px)) || 0;
    const target = Number(targetUsd) > 0 ? Number(targetUsd) : 1;
    const scale = sizeUsd > 0 ? target / sizeUsd : 0;
    const baseDec = DECIMALS[base] ?? 6;
    // legA is quote -> base on the buy venue, so its outAmount is the token
    // quantity this size actually receives (net of pool fee and price impact).
    // Scaling that by targetUsd/sizeUsd gives the quantity a $1 order buys
    // instead of inventing one from a stale mid price.
    const outRaw = Number(o.legA?.outAmount ?? o.midRaw ?? 0);
    const qty = outRaw > 0 && scale > 0 ? Number(((outRaw / 10 ** baseDec) * scale).toPrecision(8)) : null;
    const observedProfit = Number(o.profitUsd);
    const edgeBps = Number.isFinite(Number(o.netBps)) && Number(o.netBps) > 0
      ? Number(o.netBps)
      : (sizeUsd > 0 && Number.isFinite(observedProfit) && observedProfit > 0 ? observedProfit / sizeUsd * 10_000 : null);
    // Project notional needed for the requested NET dollar target at the
    // observed net edge. This is indicative, not a fresh quote.
    const targetNotionalUsd = edgeBps > 0 ? target / (edgeBps / 10_000) : null;
    const reserveSol = this._gasReserveSol(px);
    const fraction = this.walletFraction();
    const targetQuoteAmount = targetNotionalUsd == null ? null : usdToQuote(targetNotionalUsd, quote, px);
    const targetBaseAmount = targetNotionalUsd != null && Number(o.dexPx) > 0 ? targetNotionalUsd / Number(o.dexPx) : null;
    const targetWalletNeed = targetNotionalUsd == null ? null
      : o.isCex
        ? (o.direction === 'buy-dex-sell-cex'
          ? 'DEX: ' + (quote === 'SOL' && px > 0
            ? ((targetNotionalUsd / (px * Math.max(0.01, fraction))) + reserveSol).toFixed(4) + ' SOL'
            : targetQuoteAmount.toFixed(6) + ' ' + quote + ' + ' + reserveSol.toFixed(4) + ' SOL gas')
            + '; Binance: ' + (targetBaseAmount != null ? targetBaseAmount.toFixed(6) + ' ' + base : base + ' inventory')
          : 'DEX: ' + (targetBaseAmount != null ? targetBaseAmount.toFixed(6) + ' ' + base : base + ' inventory')
            + ' + ' + reserveSol.toFixed(4) + ' SOL gas; Binance: ' + targetQuoteAmount.toFixed(6) + ' ' + quote)
        : quote === 'SOL' && px > 0
          ? ((targetNotionalUsd / (px * Math.max(0.01, fraction))) + reserveSol).toFixed(4) + ' SOL incl. gas reserve'
          : targetQuoteAmount.toFixed(6) + ' ' + quote + ' + ' + reserveSol.toFixed(4) + ' SOL gas';
    const capUsd = Number(o.targetMaxTradeUsd ?? (o.isCex
      ? (this.config.binance?.cexTradeSizeUsd ?? this.config.tradeAmountUsd)
      : this.walletMaxUsd()));
    return {
      base, quote, targetUsd: target, sizeUsd,
      buyVenue: o.buyVenue ?? null, sellVenue: o.sellVenue ?? null, qty,
      profitUsd: Number.isFinite(observedProfit) ? Number((observedProfit * scale).toFixed(6)) : null,
      netBps: Number.isFinite(Number(o.netBps)) ? Number(o.netBps) : null,
      targetNotionalUsd: targetNotionalUsd == null ? null : Number(targetNotionalUsd.toFixed(2)),
      targetWalletNeed,
      targetWithinCap: targetNotionalUsd != null && Number.isFinite(capUsd) && targetNotionalUsd <= capUsd + 1e-9,
      targetCapUsd: Number.isFinite(capUsd) ? capUsd : null,
    };
  }

  /**
   * Effective per-trade size: the operator's chosen amount (the per-pair size,
   * the configured default, or a compounded one) clamped into the USD band — the
   * $20 floor is where two priority fees stop eating the spread, the $100 cap is
   * where the fixed-cost advantage stops mattering and price impact starts — and
   * then to what the wallet can actually fund for a SOL-quoted pair (≤30% of the
   * balance, minus the gas reserve, capped at $5). Keeps scan economics honest:
   * an opportunity this wallet could never afford must not look "profitable".
   */
  async effectiveAmountUsd(pair, wantUsd, solPrice) {
    await this._ensureBankroll(solPrice);
    // Auto-size: the wanted amount IS the wallet-rule amount (whatever the
    // caller or the stored per-pair size asked for), so one override here
    // sizes the scan, the thresholds and the executor alike.
    const base = this.autoSize ? this.sizeUsdFor(pair.id, solPrice) : wantUsd;
    const want = this._clampToBand(this._compoundSize(pair, base, solPrice), solPrice);
    if (pair.quote !== 'SOL' || !solPrice) return want;
    const sol = await this._walletSol();
    if (sol === null || sol === undefined) return want;
    const affordable = this._walletAffordableUsd(sol, solPrice);
    if (affordable == null) return want;
    const rounded = Number(Math.min(want, affordable).toFixed(2));
    // Announce a cap once per MATERIAL change, not once per scan: the ceiling
    // moves by a cent or two with every SOL-price tick, so an exact-match guard
    // turned one standing funding limit into a warning on every cycle (~8.6k a
    // day) and buried everything else in the log.
    const announced = this._lastSizeCap?.[pair.id];
    if (rounded < want - 0.01 && (announced == null || Math.abs(rounded - announced) >= SIZE_CAP_ANNOUNCE_USD)) {
      this._lastSizeCap = { ...this._lastSizeCap, [pair.id]: rounded };
      this.emit({ type: 'size-capped', pair: pair.id, want, effective: rounded, walletSol: sol });
    }
    return rounded;
  }

  /**
   * Compounding base: when BANKROLL_USD is not configured, seed it ONCE per
   * process from the wallet's real value (SOL + stable tokens) minus already-
   * realized profits (which the bankroll formula adds back). Deposits made
   * after startup are picked up on the next restart, or by setting
   * BANKROLL_USD explicitly in .env — deliberately NOT auto-resynced, or
   * every realized win would raise the base and cancel its own compounding.
   */
  async _ensureBankroll(solPrice) {
    if (!this.config.compound || this.config.bankrollUsd > 0 || this._bankrollSeeded) return;
    if (!this.config.keypair && !this.config.walletAddress) { this._bankrollSeeded = true; return; }
    const value = await this._walletValueUsd(solPrice);
    if (value == null) return; // transient RPC failure — retry next sizing call
    this._bankrollSeeded = true;
    const realizedUsd = (this.stats.realizedSol ?? 0) * (solPrice ?? 160);
    this.config.bankrollUsd = Number(Math.max(value - realizedUsd, 1).toFixed(2));
    this.emit({ type: 'bankroll-seeded', bankrollUsd: this.config.bankrollUsd, walletUsd: Number(value.toFixed(2)) });
  }

  /** Wallet value in USD: SOL balance + USDC + USDT holdings at solPrice. */
  async _walletValueUsd(solPrice) {
    try {
      await this.initExecutor();
      const owner = (this.config.keypair ?? { publicKey: new PublicKey(this.config.walletAddress) }).publicKey.toBase58();
      const sol = await this.executor.connection.getBalance(owner) / 1e9;
      let stables = 0;
      for (const mint of [MINTS.USDC, MINTS.USDT]) {
        const accounts = await this.executor.connection.getTokenAccountsByOwner(owner, mint);
        for (const a of accounts) stables += Number(a.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0);
      }
      const px = solPrice ?? this._lastPrices?.[MINTS.SOL] ?? 160;
      return sol * px + stables;
    } catch { return null; }
  }

  /** Bankroll-compounded size for a pair (compounding can be disabled).
   *  Without a known bankroll the factor stays 1 — the old fallback that
   *  used the per-trade size as "bankroll" made sizes swing wildly. */
  _compoundSize(pair, wantUsd, solPrice) {
    if (!this.config.compound) return wantUsd;
    const base = this.config.bankrollUsd > 0 ? this.config.bankrollUsd : 0;
    if (base <= 0) return wantUsd;
    const solPx = solPrice ?? this._lastPrices?.[MINTS.SOL] ?? 160;
    const bankroll = base + this.stats.realizedSol * solPx;
    const f = this.memory.compoundFactor(bankroll, base);
    if (Math.abs(f - (this._lastFactor?.[pair.id] ?? 1)) > 0.005) {
      this._lastFactor = { ...this._lastFactor, [pair.id]: f };
      this.emit({ type: 'size-compounded', pair: pair.id, factor: Number(f.toFixed(3)), bankroll: Number(bankroll.toFixed(2)) });
    }
    return wantUsd * f;
  }

  /**
   * Feed a finished trade into memory: expectation vs realized result, per
   * pair and per venue. Raises the pair's adaptive floor when history shows
   * realized results lag quotes, and trips the loss-streak breaker.
   */
  _rememberOutcome(record, op, chosen, notionalUsd = null, { halfDone = false } = {}) {
    try {
      const sizeUsd = notionalUsd
        ?? this.pairAmounts.get(op.pair)
        ?? this.config.tradeAmountUsd;
      const entry = this.memory.record({
        pair: op.pair,
        buyVenue: chosen?.bk ?? op.buyVenue,
        sellVenue: chosen?.sk ?? op.sellVenue,
        netBps: record.expectedNetBps ?? 0,
        sizeUsd,
        realizedSol: record.realizedSol ?? null,
        solPrice: this._lastPrices?.[MINTS.SOL] ?? 160,
        halfCompleted: halfDone || !!record.halfCompleted,
      });
      // Circuit breaker: N consecutive realized losses pauses the pair.
      const m = this.memory.pairMeta[op.pair];
      if (m && m.lossStreak >= (this.config.maxLossStreak ?? 3)) {
        m.pausedUntil = Date.now() + (this.config.pauseMinutes ?? 30) * 60_000;
        this.memory.save();
        this.emit({ type: 'pair-paused', pair: op.pair, lossStreak: m.lossStreak, until: m.pausedUntil });
        this.telegram.send(tgMessage.breaker({ pair: op.pair, lossStreak: m.lossStreak, until: m.pausedUntil }));
      }
      // Live-update the adaptive floor for the next scan cycle.
      const pair = this.getPair(op.pair);
      if (pair) {
        const base = pair.minProfitBps ?? this.config.minProfitBps;
        pair._adaptiveMinBps = this.memory.adaptiveMinBps(op.pair, base);
      }
      // Windowed protections (Freqtrade-style): evaluated immediately after
      // every realized result so locks apply now, not on the next scan.
      this._applyProtections(op.pair);
      return entry;
    } catch { /* memory must never break trading */ }
  }

  /**
   * Evaluate Freqtrade-style windowed protections and set locks:
   *  - StoplossGuard: >= tradeLimit losses in the lookback window -> lock the
   *    pair, and (opt-in) lock ALL auto trading globally;
   *  - MaxDrawdown: realized-P&L drawdown in the window -> global lock;
   *  - LowProfitPairs: pair's summed realized bps below floor -> pair lock.
   * Global locks block auto execution only — manual dashboard trades stay
   * possible (a human override is explicit), matching the breaker's bypass.
   * Locks are the LONGER of existing and new, never shortened mid-window.
   */
  _applyProtections(triggerPair) {
    const P = this.config.protections ?? {};
    const note = (kind, scope, detail) => {
      this.emit({ type: 'protection-lock', kind, scope, ...detail });
      this.telegram.send(tgMessage.protection({ kind, scope, ...detail }));
    };
    const extendPair = (pairId, lock, kind) => {
      const cur = this._pairLocks.get(pairId);
      if (lock.until > (cur?.until ?? 0)) {
        this._pairLocks.set(pairId, { ...lock, kind });
        note(kind, pairId, lock);
      }
    };
    const sg = P.stoplossGuard ?? {};
    if (sg.enabled) {
      const g = this.memory.windowedLosses(null, sg);
      if (g && g.until > (this._globalLockUntil ?? 0)) {
        this._globalLockUntil = g.until;
        note('StoplossGuard', 'GLOBAL', { ...g, pair: triggerPair });
      }
      if (triggerPair) {
        const per = this.memory.windowedLosses(triggerPair, sg);
        if (per) extendPair(triggerPair, per, 'StoplossGuard');
      }
    }
    const dd = P.maxDrawdown ?? {};
    if (dd.enabled) {
      const d = this.memory.maxDrawdown(dd);
      if (d && d.until > (this._globalLockUntil ?? 0)) {
        this._globalLockUntil = d.until;
        note('MaxDrawdown', 'GLOBAL', d);
      }
    }
    const lp = P.lowProfit ?? {};
    if (lp.enabled && triggerPair) {
      const l = this.memory.lowProfit(triggerPair, lp);
      if (l) {
        // The lock reason is reported as an amount of the pair's quote asset
        // (the accrued shortfall), not a bps total.
        const quote = quoteAsset(triggerPair);
        const sizeUsd = this.pairAmounts.get(triggerPair) ?? this.config.tradeAmountUsd;
        const sumQuote = edgeInQuote(l.sumBps, sizeUsd, quote, this.solPriceUsd());
        extendPair(triggerPair, { ...l, quote, sumQuote, sumText: fmtQuote(sumQuote, quote, { sign: true }) }, 'LowProfitPairs');
      }
    }
  }

  /* ---------- runtime protections control (dashboard sliders) ----------
   * Knobs live on this.config and are re-read on every _applyProtections /
   * execution, so changes take effect immediately. Overrides are persisted to
   * memory.json (meta.protectionOverrides) and re-applied at boot — note a
   * redeploy with an ephemeral container still resets them; env vars remain
   * the source of truth for permanent values. Locks are only ever EXTENDED by
   * re-evaluation; clearProtectionLocks() is the explicit human override. */
  _lockState() {
    return {
      globalLockUntil: this._globalLockUntil ?? 0,
      globalLocked: (this._globalLockUntil ?? 0) > Date.now(),
      globalLockKind: this._globalLockKind ?? null,
      pairs: Object.fromEntries([...(this._pairLocks ?? new Map()).entries()]
        .filter(([, l]) => l.until > Date.now())
        .map(([k, l]) => [k, { kind: l.kind, until: l.until }])),
      pausedPairs: Object.entries(this.memory.pairMeta ?? {})
        .filter(([, m]) => (m.pausedUntil ?? 0) > Date.now())
        .map(([p, m]) => ({ pair: p, until: m.pausedUntil, lossStreak: m.lossStreak ?? 0 })),
    };
  }

  protectionsView() {
    const P = this.config.protections ?? {};
    return {
      knobs: {
        maxLossStreak: this.config.maxLossStreak ?? 3,
        pauseMinutes: this.config.pauseMinutes ?? 30,
        cooldownSec: this.config.cooldownSec ?? 60,
        stoplossGuard: { enabled: false, lookbackMin: 240, tradeLimit: 4, stopMin: 60, ...(P.stoplossGuard ?? {}) },
        maxDrawdown: { enabled: true, lookbackMin: 1440, maxDrawdownUsd: 5, stopMin: 120, ...(P.maxDrawdown ?? {}) },
        lowProfit: { enabled: true, lookbackMin: 360, tradeLimit: 3, requiredBps: 0, stopMin: 90, ...(P.lowProfit ?? {}) },
      },
      state: this._lockState(),
      persisted: this.memory.getMeta('protectionOverrides', null) != null,
    };
  }

  _applyProtectionOverrides(patch) {
    if (!patch || typeof patch !== 'object') return;
    const c = this.config;
    if (patch.maxLossStreak !== undefined) c.maxLossStreak = patch.maxLossStreak;
    if (patch.pauseMinutes !== undefined) c.pauseMinutes = patch.pauseMinutes;
    if (patch.cooldownSec !== undefined) c.cooldownSec = patch.cooldownSec;
    c.protections ??= {};
    for (const g of ['stoplossGuard', 'maxDrawdown', 'lowProfit']) {
      if (patch[g] && typeof patch[g] === 'object') c.protections[g] = { ...(c.protections[g] ?? {}), ...patch[g] };
    }
  }

  setProtections(patch = {}) {
    const bounded = (v, lo, hi) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : null;
    };
    const clean = {};
    if (patch.maxLossStreak !== undefined) clean.maxLossStreak = bounded(patch.maxLossStreak, 1, 50);
    if (patch.pauseMinutes !== undefined) clean.pauseMinutes = bounded(patch.pauseMinutes, 1, 1440);
    if (patch.cooldownSec !== undefined) clean.cooldownSec = bounded(patch.cooldownSec, 0, 3600);
    const groups = {
      stoplossGuard: { enabled: 'bool', lookbackMin: [5, 10080], tradeLimit: [1, 100], stopMin: [5, 1440] },
      maxDrawdown: { enabled: 'bool', lookbackMin: [5, 10080], maxDrawdownUsd: [0.1, 1e6], stopMin: [5, 1440] },
      lowProfit: { enabled: 'bool', lookbackMin: [5, 10080], tradeLimit: [1, 100], requiredBps: [-10000, 10000], stopMin: [5, 1440] },
    };
    for (const [g, spec] of Object.entries(groups)) {
      const input = patch[g];
      if (!input || typeof input !== 'object') continue;
      const out = {};
      for (const [k, rule] of Object.entries(spec)) {
        if (input[k] === undefined) continue;
        out[k] = rule === 'bool' ? !!input[k] : bounded(input[k], rule[0], rule[1]);
      }
      for (const k of Object.keys(out)) if (out[k] === null) delete out[k];
      if (Object.keys(out).length) clean[g] = out;
    }
    for (const k of Object.keys(clean)) if (clean[k] === undefined || clean[k] === null) delete clean[k];
    if (!Object.keys(clean).length) throw new Error('No valid protection fields in request');
    this._applyProtectionOverrides(clean);
    this.memory.setMeta('protectionOverrides', { ...(this.memory.getMeta('protectionOverrides', {}) ?? {}), ...clean });
    this._applyProtections(null); // re-evaluate locks with the new knobs (extends only)
    this.emit({ type: 'protections-updated', updated: clean });
    return this.protectionsView();
  }

  clearProtectionLocks() {
    this._globalLockUntil = 0;
    this._globalLockKind = null;
    this._pairLocks.clear();
    this.emit({ type: 'protections-cleared' });
    return { ok: true, state: this._lockState() };
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(event) { for (const fn of this.listeners) { try { fn(event); } catch { /* listener error */ } } }

  async initExecutor() {
    if (this.executor) return this.executor;
    this.executor = await new Executor({ config: this.config }).init();
    return this.executor;
  }

  getPair(id) { return this.config.pairs.find((p) => p.id === id); }

  setPairEnabled(id, enabled) {
    if (!this.getPair(id)) throw new Error(`Unknown pair ${id}`);
    if (enabled) this.enabledPairs.add(id); else this.enabledPairs.delete(id);
    this.emit({ type: 'pairs-changed', enabled: [...this.enabledPairs] });
  }

  /**
   * Set a pair's size in USD. The value is clamped into the band before it is
   * stored, so a caller can never leave the bot holding a size it would refuse
   * to trade (the endpoint returns the effective amount). The band is the
   * guardrail the operator asked for: $20 minimum, $100 maximum.
   */
  setPairAmount(id, amountUsd) {
    if (!this.getPair(id)) {
      throw new Error(`Unknown pair ${id}`);
    }
    if (!(amountUsd > 0)) throw new Error('Amount must be > 0');
    return this._storeSize(id, this._clampUsd(Number(amountUsd)), this.solPriceUsd());
  }

  /** Set a pair's size in its OWN quote asset (SOL for X/SOL pairs, USDT for
   *  stable-quoted ones) — the legacy unit a few API clients still speak. The
   *  amount is converted to USD and clamped into the band here, so a caller can
   *  never leave the bot holding a size it would refuse to trade. */
  setPairAmountQuote(id, amountQuote) {
    if (!this.getPair(id)) throw new Error(`Unknown pair ${id}`);
    if (!(amountQuote > 0)) throw new Error('Amount must be > 0');
    const px = this.solPriceUsd();
    const quote = quoteAsset(this.getPair(id));
    const usd = quote === 'SOL' ? Number(amountQuote) * px : Number(amountQuote);
    return this._storeSize(id, this._clampUsd(usd, px), px);
  }

  /**
   * Persist a pair's size (USD + the SOL mirror) and announce the change.
   * USD is the source of truth; `amountQuote`/`amountSol` are mirrors in the
   * pair's own asset for callers that still speak it.
   */
  _storeSize(id, usd, solPrice) {
    const px = Number(solPrice) > 0 ? Number(solPrice) : this.solPriceUsd();
    const sizeUsd = Number(usd.toFixed(2));
    const sol = Number((sizeUsd / px).toFixed(6));
    this.pairAmounts.set(id, sizeUsd);
    this.pairAmountsSol.set(id, sol);
    this.emit({ type: 'amounts-changed', amounts: Object.fromEntries(this.pairAmounts), amountsSol: Object.fromEntries(this.pairAmountsSol) });
    const quote = quoteAsset(this.getPair(id) ?? id);
    return {
      amountUsd: sizeUsd,
      amountSol: sol,
      amountQuote: Number((quote === 'SOL' ? sol : sizeUsd).toFixed(quote === 'SOL' ? 6 : 4)),
      quote,
      sol,
    };
  }

  setAutoTrade(on) {
    this.autoTrade = !!on;
    this.emit({ type: 'auto-trade-changed', autoTrade: this.autoTrade });
  }

  /**
   * Toggle auto-sizing (the dashboard's Auto-size button / POST /api/sizing).
   * Persisted in memory.json so the choice survives restarts; switching it
   * re-derives every pair's SOL mirror immediately so the next scan quotes at
   * the new size.
   */
  setAutoSize(on) {
    this.autoSize = !!on;
    this.memory.setMeta('autoSize', this.autoSize);
    this._syncAmounts(this.solPriceUsd());
    this.emit({ type: 'auto-size-changed', autoSize: this.autoSize });
    return { ok: true, autoSize: this.autoSize, sizing: this.sizingView() };
  }

  /** Jupiter requests/minute the client is paced at (0 = auto). */
  _jupiterRatePerMin() {
    const set = Number(this.config.jupMaxPerMinute) || 0;
    if (set > 0) return set;
    return this.config.jupApiKey ? 55 : 26;
  }

  /**
   * Quotes this cycle may spend. A combo costs one quote per leg (2) plus one
   * shared price call per cycle, so the budget is derived from the pacing rate
   * (rate × interval) unless SCAN_QUOTES_PER_CYCLE overrides it. This is what
   * makes a 10s cycle finish in seconds rather than queuing for minutes.
   *
   * With 16 pairs and a tiny per-cycle budget, the rotation prices one ladder per
   * tick and the rest of the board ages out — which looks like a frozen scanner even
   * when the scanner is healthy. Bump the floor so a normal cycle prices several
   * ladders, letting the arbitrage scanner actually populate the opportunity table.
   */
  _quotesPerCycle() {
    const explicit = Number(this.config.scanQuotesPerCycle) || 0;
    if (explicit > 0) return explicit;
    const cycleSec = Math.max(1, (this.config.scanIntervalMs || 10_000) / 1000);
    const budget = Math.floor(this._jupiterRatePerMin() * (cycleSec / 60));
    return Math.max(6, budget - 1);
  }

  /**
   * Quotes one cross-DEX ladder spends: one price per venue stack plus the round
   * trip that buys on the cheapest and sells on the richest. Capped by the
   * per-cycle quote budget so a ladder is always affordable, floored at 3 (two
   * venues to compare against each other plus one round trip).
   */
  _ladderQuotes() {
    const stacks = Scanner.LADDER_STACKS.length;
    // NEVER fewer than 6: three venue prices to rank (four attempts — a venue
    // with no direct pool costs a quote and returns nothing) plus the two
    // round-trip legs. The per-cycle budget is a soft target (Jupiter pacing and
    // the wall-clock deadline are the real caps), so a keyless cycle may overrun
    // it to finish one honest ladder rather than buy a price it cannot compare
    // against anything.
    return Math.max(6, Math.min(this._quotesPerCycle(), stacks + 2));
  }

  _cycleBudgetMs() {
    const interval = Number(this.config.scanIntervalMs) || 10_000;
    // 80% of the interval, not 50%: the quote budget (Jupiter pacing) is the
    // real cap, and a half-interval wall clock silently threw away the rest of
    // it — measured cycles finished in 1.7s out of a 5s slot and cached one
    // combo per tick. The last 20% still covers the shared price call, the
    // batched Binance book scan and persistence.
    return Math.max(1_000, Math.min(60_000, Math.floor(interval * 0.8)));
  }

  /**
   * Breadth-first scan job list: round 0 is every pair's first combo, round 1
   * every pair's second, and so on — so one pass touches EVERY pair before any
   * pair is scanned deeper. The cursor advances by the per-cycle budget, which
   * is what bounds each cycle's wall time.
   */  _scanJobs(enabled, { full = false } = {}) {
    // Order by STALENESS, not by catalog position. With a 4-quote budget and
    // ~100 jobs, a fixed breadth-first cursor means the first few pairs in
    // `config.pairs` are refreshed on every rotation while the tail waits
    // minutes (enabling two extra pairs used to visibly starve JUP/SOL).
    // Oldest-result-first makes every pair refresh in fair, bounded time
    // whatever the catalog order is. Pairs flagged structurally unprofitable
    // go last so they can never crowd out a pair that can pay.
    const now = Date.now();
    // A retired pair is held out of the ROTATION (its evidence says no size can
    // make it pay) but is re-probed once per RETIRE_REPROBE_SEC: due for a probe,

    // it re-enters the list as the stalest pair, so it is priced before healthy
    // ones and can reinstate itself. `full` (the dashboard's "Scan now") prices
    // everything, retirees included — that is the manual override.
    const retireReprobeMs = Math.max(0, Number(this.config.retireReprobeSec ?? 1800)) * 1000;
    // Held = retired AND not yet due for its next probe (a due retiree is a
    // normal stale job, which is how it gets re-priced without special cases).
    const retireHeld = (p) => this._isRetired(p.id)
      && now - this._pairAttemptAt(p.id) < retireReprobeMs;
    const held = (p) => !full && retireHeld(p);
    // A pair that CANNOT pay its fixed cost (stable↔stable quotes ~1 bps gross
    // against a ~28 bps fixed cost) is not worth a single request while the
    // Jupiter budget is the bottleneck. Such a pair used to take its share of
    // every sweep, and with TWO of them enabled the whole board went stale and
    // red — exactly what happened when USDC/USDT + USDT/USDC were switched on,
    // and exactly what switching them back off "fixed". They are re-probed
    // every REPROBE window (default 10 min) so a market change is still seen,
    // and "Scan now" always prices everything.
    const reprobeMs = Number(this.config.unprofitableReprobeMs) || 10 * 60_000;
    // A pair whose base and quote are the SAME token (the catalog's SOL/SOL) has
    // no swap to price: Jupiter answers NO_ROUTES_FOUND for SOL -> SOL every
    // time, so it burned a rotation slot on every tick and sat permanently in
    // `scan.failures`, making a healthy board look broken.
    const selfPair = (p) => p.base && p.base === p.quote;
    const skipped = enabled.filter((p) => selfPair(p) || held(p)
      || (p.unprofitableReason && now - this._pairAttemptAt(p.id) < reprobeMs));
    this._budgetSkipped = skipped.length;
    this._budgetSkippedPairs = skipped.map((p) => p.id);
    // Pairs kept in the list but only ever as the picker's LEFTOVERS: they
    // cannot pay their fixed cost, so they may never take a quote from a pair
    // that can. This is why enabling them no longer blanks the whole board.
    this._lowPriorityPairs = enabled
      .filter((p) => p.unprofitableReason || this._isRetired(p.id))
      .map((p) => p.id);
    const perPair = enabled
      .filter((p) => !skipped.includes(p))
      .map((p) => ({ pair: p, fresh: this._pairAttemptAt(p.id) }));
    // The open-API signal provider can only REORDER the rotation:
    // a pair somebody else says is mispriced right now is priced sooner. The
    // trade itself still has to clear the on-chain re-quote and the snipe
    // gate, so a wrong hint costs a scan, never a position.
    const boostOf = (p) => this.signalBook.boostFor({ id: p.id, base: p.base, mint: MINTS[p.base] });
    perPair.sort((a, b) => {
      const flag = (x) => ((x.pair.unprofitableReason || this._isRetired(x.pair.id)) ? 1 : 0);
      return (flag(a) - flag(b)) || (boostOf(b.pair) - boostOf(a.pair)) || (a.fresh - b.fresh);
    });
    // ONE job per pair, and that job prices the WHOLE venue ladder (every DEX
    // stack for the same token) wherever it lands. The old job list was one
    // entry per pre-baked buy×sell combo, so a pair could only ever be sniper-
    // priced on the handful of combos its turn reached — the cross-DEX edge was
    // whatever `DEFAULT_MATRIX` happened to contain, not whichever DEX was
    // actually out of line. A ladder job is the unit the rotation now spends.
    const cost = this._ladderQuotes();
    return perPair.map(({ pair, fresh }) => {
      const fail = this._scanFailAt?.get(pair.id);
      return {
        pair, ladder: true, cost, freshAt: fresh,
        // How strongly an external provider currently points at this pair
        // (0 = nothing, 1 = a live spread on this pair's own mint).
        signalBoost: boostOf(pair),
        // Quotes from this pair are failing: usable only as a last resort.
        backoff: Boolean(fail && fail.until > Date.now()),
        // A pair that structurally cannot pay may be re-probed, but never at the
        // expense of a pair that can actually trade. It gets the picker's
        // leftovers instead of a slice of every cycle's few quotes.
        unprofitable: Boolean(pair.unprofitableReason),
        // Held by its own recorded evidence (not due for a re-probe yet). Only
        // reachable in a full sweep, which deliberately prices retirees too.
        retired: this._isRetired(pair.id) && !full,
      };
    });
  }

  /**
   * Next ladder to price in a rate-limited cycle: the STALEST healthy pair.
   *
   * The job list is already sorted by staleness (`_scanJobs`), so this is a
   * round robin over pairs whatever the catalog order — which is what stops
   * adding or enabling a pair from starving the ones at the tail. A pair that
   * is backing off after quote failures, or that structurally cannot pay its
   * fixed cost, only gets picked when nothing healthier is left; one broken
   * mint can then never pin the whole rotation.
   */
  _pickRotationJob(jobs, picked) {
    const taken = new Set(picked);
    const pairsTaken = new Set(picked.map((j) => j.pair.id));
    const open = jobs.filter((j) => !taken.has(j) && !pairsTaken.has(j.pair.id));
    const pick = open.find((j) => !j.backoff && !j.unprofitable && !j.retired)
      ?? open.find((j) => !j.backoff)
      ?? open[0]
      ?? null;
    if (pick) this._scanCursor = Math.max(0, jobs.indexOf(pick));
    return pick;
  }

  /**
   * When this pair was last ATTEMPTED — a successful quote OR a failure.
   * Ordering the rotation on successes alone is what let one failing pair
   * monopolise the cursor (see _registerScanFailure).
   */
  _pairAttemptAt(pairId) {
    return Math.max(this._pairFreshness(pairId), this._scanFailAt?.get(pairId)?.at ?? 0);
  }

  /**
   * Record a quote failure so the pair cannot hold the rotation hostage, and
   * back it off exponentially (30s → 60s → … capped at 10 min). A delisted
   * mint or a permanently unroutable route then costs the rotation one attempt
   * every few minutes instead of one every cycle; the pair keeps its last
   * known row (with its age) on the board meanwhile.
   */
  _registerScanFailure(pair, err) {
    if (!this._scanFailAt) this._scanFailAt = new Map();
    const prev = this._scanFailAt.get(pair.id);
    const count = (prev?.count ?? 0) + 1;
    const waitMs = Math.min(10 * 60_000, 30_000 * 2 ** Math.min(count - 1, 4));
    this._scanFailAt.set(pair.id, {
      at: Date.now(),
      until: Date.now() + waitMs,
      count,
      waitSec: Math.round(waitMs / 1000),
      error: String(err?.message || err || '').slice(0, 160),
    });
  }

  /** Timestamp of the newest cached quote for a pair (0 = never scanned). */
  _pairFreshness(pairId) {
    const combos = this._comboCache.get(pairId);
    if (!combos || !combos.size) return 0;
    let newest = 0;
    for (const { at } of combos.values()) if (at > newest) newest = at;
    return newest;
  }

  /**
   * The gross gap a pair's OWN floor needs, at the cheapest size it can be paid
   * at: the largest notional the bot may trade. Fixed fees (priority + Jito tip,
   * two legs) fall as size rises, so this is the most forgiving bar the pair
   * will ever face — the right one to compare a recorded peak against when the
   * question is "can this pair EVER trade?", not "can it trade at its size".
   *
   * Returns nulls when the numbers are not available (no price yet, no band), in
   * which case no verdict is drawn rather than an invented one.
   */
  _retireBar(pair) {
    const px = this.solPriceUsd();
    const band = this.sizeBand(px);
    const floorBps = Number(pairSettings(this.config, pair).minProfitBps);
    const capUsd = Number(band?.maxUsd);
    if (!Number.isFinite(floorBps) || !(capUsd > 0)) {
      return { floorBps: null, costBpsAtCap: null, capUsd: null };
    }
    const tip = this.config.jitoEnabled === false
      ? 0
      : Math.max(0, Number(this.config.jitoTipLamports ?? 1_000));
    const fixedUsd = fixedCostUsd({
      estPriorityFeeLamports: Math.max(0, Number(this.config.estPriorityFeeLamports ?? 30_000)),
      solPriceUsd: px,
      legs: 2,
      jitoTipLamports: tip,
    });
    const bufferBps = Math.max(0, Number(this.config.executionBufferBps ?? 8));
    return {
      floorBps,
      costBpsAtCap: bufferBps + (fixedUsd / capUsd) * 10_000,
      capUsd,
    };
  }

  /** Is this pair currently held out of the rotation by its own evidence? */
  _isRetired(pairId) {
    return this._retired.has(pairId);
  }

  /**
   * Record the best gross gap a freshly priced ladder showed, then re-judge the
   * pair. One observation per ladder (not per combo): the ladder is what the
   * rotation paid for, and its best route is the pair's demonstrated ceiling.
   */
  _notePairGross(pair, combos) {
    if (this.config.autoRetirePairs === false) return;
    let best = null;
    for (const c of combos ?? []) {
      if (!Number.isFinite(Number(c?.grossBps))) continue;
      if (!best || Number(c.grossBps) > Number(best.grossBps)) best = c;
    }
    if (!best) return;
    const now = Date.now();
    const opts = {
      now,
      windowMs: Math.max(1, Number(this.config.retireEvidenceSec ?? RETIRE_DEFAULTS.windowMs / 1000)) * 1000,
      maxSamples: RETIRE_DEFAULTS.maxSamples,
    };
    const evidence = addEvidence(this._pairGross.get(pair.id) ?? [], {
      at: now,
      grossBps: Number(best.grossBps),
      buy: best.buyVenue ?? null,
      sell: best.sellVenue ?? null,
    }, opts);
    this._pairGross.set(pair.id, evidence);
    this._refreshRetirement(pair, evidence);
  }

  /**
   * Decide whether a pair should be held out of the rotation, and emit the
   * transition ONCE. The verdict is a pure function of the evidence and the
   * current bar (see src/retire.js), so a reinstatement needs no separate path:
   * the moment a fresh quote beats the bar the verdict flips, and the pair is
   * back in the normal rotation.
   */
  _refreshRetirement(pair, evidence = this._pairGross.get(pair.id) ?? []) {
    if (this.config.autoRetirePairs === false) return null;
    const bar = this._retireBar(pair);
    const verdict = retireVerdict({
      samples: evidence,
      floorBps: bar.floorBps,
      costBpsAtCap: bar.costBpsAtCap,
      capUsd: bar.capUsd,
      marginBps: Number(this.config.retireMarginBps ?? RETIRE_DEFAULTS.marginBps),
      minSamples: Number(this.config.retireMinSamples ?? RETIRE_DEFAULTS.minSamples),
      minSpanMs: Math.max(0, Number(this.config.retireMinSpanSec ?? RETIRE_DEFAULTS.minSpanMs / 1000)) * 1000,
      now: Date.now(),
    });
    const was = this._retired.get(pair.id) ?? null;
    if (verdict.retired) {
      const record = {
        pair: pair.id,
        since: was?.since ?? Date.now(),
        updatedAt: Date.now(),
        ...verdict,
      };
      this._retired.set(pair.id, record);
      if (!was) this.emit({ type: 'pair-retired', pair: pair.id, reason: record.reason, ...verdict });
      return record;
    }
    if (was) {
      this._retired.delete(pair.id);
      // The bar differs between the two directions, so say which number the
      // fresh quote beat (`peakGrossBps` is the new best-ever gap).
      this.emit({
        // Spread FIRST: verdict.reason is null by definition on a reinstatement
        // (there is nothing blocking), so a later spread would erase the reason.
        ...verdict,
        type: 'pair-reinstated',
        pair: pair.id,
        reason: `a fresh ladder quoted ${Number(verdict.peakGrossBps).toFixed(1)} bps gross, enough for the ${Number(verdict.needGrossBps).toFixed(1)} bps this pair needs`,
        retiredForMs: Date.now() - (was.since ?? Date.now()),
      });
    }
    return null;
  }

  /**
   * Price ONE pair's ladder right now — the dashboard's per-pair "Re-probe".
   *
   * The rotation already re-probes a retiree on a timer (RETIRE_REPROBE_SEC);
   * this is the operator asking for that probe NOW — after a market move, or
   * before deciding to disable a pair. It spends the same ~6 quotes one rotation
   * slot does, so it refuses to run alongside a cycle or a sweep, and it records
   * the ladder exactly as a scan would: one wide gap reinstates a retiree on the
   * spot, and the returned numbers are the same ones `scan.retiredPairs` shows.
   *
   * Quote calls only — this never touches the wallet and never trades.
   */
  async probePair(id) {
    const pair = this.getPair(id);
    if (!pair) throw new Error(`Unknown pair ${id}`);
    if (!this.enabledPairs.has(pair.id)) throw new Error(`${pair.id} is disabled — enable it before probing`);
    if (this.scanning) throw new Error('a scan cycle is in flight — try again in a moment');
    if (this._sweep) throw new Error('a full sweep is running — try again when it finishes');
    const saved = this.config.tradeAmountUsd;
    const px = this.solPriceUsd();
    const quote = quoteAsset(pair);
    const bar = this._retireBar(pair);
    const margin = Number(this.config.retireMarginBps ?? RETIRE_DEFAULTS.marginBps) || 0;
    const needBps = bar.floorBps != null && bar.costBpsAtCap != null
      ? bar.floorBps + bar.costBpsAtCap + margin
      : null;
    try {
      const want = this.pairAmounts.get(pair.id) ?? saved;
      this.config.tradeAmountUsd = await this.effectiveAmountUsd(pair, want, this._lastPrices?.[MINTS.SOL] ?? null) ?? want;
      const ladder = await this.scanner.scanLadder(pair, { maxQuotes: this._ladderQuotes() });
      if (!ladder?.all?.length) {
        this._registerScanFailure(pair, new Error('no route for this combo — neither leg quoted'));
        const verdict = this._retired.get(pair.id) ?? null;
        const out = { pair: pair.id, priced: false, retired: Boolean(verdict), reason: verdict?.reason ?? null };
        this.emit({ type: 'pair-probe', ...out });
        return out;
      }
      this._rememberLadder(pair, ladder);
      this._lastProgressAt = Date.now();
      const best = ladder.best ?? ladder.all[0] ?? null;
      const peak = peakOf(this._pairGross.get(pair.id));
      const peakBps = Number.isFinite(Number(peak?.grossBps)) ? Number(peak.grossBps) : null;
      const verdict = this._retired.get(pair.id) ?? null;
      const out = {
        pair: pair.id,
        priced: true,
        // false means the probe REINSTATED it (or it was never retired).
        retired: Boolean(verdict),
        reason: verdict?.reason ?? null,
        // Amounts at the cap, the size the bar is defined at — same units as the
        // dashboard's retired table, so the toast needs no bps arithmetic.
        quote,
        capUsd: bar.capUsd,
        grossBps: Number.isFinite(Number(best?.grossBps)) ? Number(best.grossBps) : null,
        netBps: Number.isFinite(Number(best?.netBps)) ? Number(best.netBps) : null,
        peakGrossBps: peakBps,
        peakQuote: peakBps == null ? null : edgeInQuote(peakBps, bar.capUsd, quote, px),
        needGrossBps: needBps == null ? null : Number(needBps.toFixed(2)),
        needQuote: needBps == null ? null : edgeInQuote(needBps, bar.capUsd, quote, px),
      };
      this.emit({ type: 'pair-probe', ...out });
      return out;
    } finally {
      this.config.tradeAmountUsd = saved;
    }
  }

  /**
   * Cache one freshly priced cross-DEX ladder; returns the pair's merged scan
   * result (`{ pair, best, all }`) or null when no round trip could be quoted.
   *
   * Each tested (buy venue, sell venue) pair lands in the combo cache under the
   * same `buyKey|sellKey` key the executor re-quotes from, so execution fires
   * the very route the scan ranked — and the ladder's full venue price table is
   * kept separately for display.
   */
  _rememberLadder(pair, ladder) {
    this._scanFailAt?.delete(pair.id);
    let combos = this._comboCache.get(pair.id);
    if (!combos) { combos = new Map(); this._comboCache.set(pair.id, combos); }
    for (const combo of ladder.all ?? []) {
      combos.set(`${combo.buyVenue}|${combo.sellVenue}`, { combo, at: Date.now() });
      this._recordGateSample(pair, combo);
    }
    // Feed the retirement evidence: the pair's best gap at this moment, compared
    // on every ladder with what its own floor needs (see _refreshRetirement).
    this._notePairGross(pair, ladder.all ?? []);
    this._ladderByPair.set(pair.id, {
      at: Date.now(),
      prices: ladder.prices ?? [],
      buyVenue: ladder.buyVenue,
      sellVenue: ladder.sellVenue,
      skipped: ladder.skipped ?? [],
    });
    if (!ladder.best) return null;
    const all = [...combos.values()].map((c) => c.combo).sort((a, b) => b.netBps - a.netBps);
    return { pair, best: ladder.best, all };
  }

  /**
   * Append one priced round trip to the scan recorder (JSON Lines).
   *
   * This is the EVIDENCE side of the snipe gate: every combo the ladder priced
   * is written with the raw amounts that produced it, at the notional and SOL
   * price it was priced at. `scripts/replay-gate.mjs` re-runs those numbers
   * through the same `evaluateSpread` + `_snipeGate`, so a blocked pair can be
   * diagnosed offline (and re-sized: "what if $50?") without a single quote.
   *
   * Recording is best-effort by design — a full disk, a read-only workspace or a
   * rotated file must never fail a scan, so every error is swallowed here.
   * `needsAta` is left null on purpose: at scan time it is unknown, and the
   * harness can be asked about both cases.
   */
  _recordGateSample(pair, combo) {
    const file = this.config.scanRecordFile;
    if (!file || this.config.recordScans === false || !combo?.legA || !combo?.legB) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const cap = Number(this.config.scanRecordMaxBytes ?? 5_000_000);
      try {
        if (cap > 0 && fs.statSync(file).size >= cap) fs.renameSync(file, `${file}.1`);
      } catch { /* no file yet */ }
      const round = (v) => (Number.isFinite(Number(v)) ? Number(Number(v).toFixed(4)) : null);
      fs.appendFileSync(file, `${JSON.stringify({
        at: nowIso(),
        pair: pair.id,
        buy: combo.buyVenue ?? null,
        sell: combo.sellVenue ?? null,
        notionalUsd: round(this.config.tradeAmountUsd),
        solPriceUsd: round(this.config.solPriceUsd ?? this.solPriceUsd()),
        legA: { inAmount: combo.legA.inAmount, outAmount: combo.legA.outAmount },
        legB: { inAmount: combo.legB.inAmount, outAmount: combo.legB.outAmount },
        grossBps: round(combo.grossBps),
        netBps: round(combo.netBps),
        costBps: round(combo.costBps),
        needsAta: null,
      })}\n`);
    } catch { /* recording must never break a scan */ }
  }

  /** Cache one freshly quoted combo; returns the pair's merged scan result. */
  _rememberCombo(pair, job, combo) {
    // A live quote proves the pair is routable again: clear its failure
    // backoff so the rotation returns to it on normal staleness.
    this._scanFailAt?.delete(pair.id);
    const key = `${job.buyKey}|${job.sellKey}`;
    let combos = this._comboCache.get(pair.id);
    if (!combos) { combos = new Map(); this._comboCache.set(pair.id, combos); }
    combos.set(key, { combo, at: Date.now() });
    const all = [...combos.values()].map((c) => c.combo).sort((a, b) => b.netBps - a.netBps);
    return { pair, best: all[0] ?? combo, all };
  }

  /** Flatten the combo cache into the dashboard's opportunity rows. */
  _flatFromCache() {
    const now = Date.now();
    const flat = [];
    for (const [pairId, combos] of this._comboCache) {
      const pair = this.config.pairs.find((p) => p.id === pairId);
      if (!pair || !this.enabledPairs.has(pairId)) continue;
      const solPx = this.solPriceUsd();
      const quote = quoteAsset(pair);
      // The row's size is the size an execution would use (the SOL size restated
      // at the current price), so a displayed profit is a tradable profit.
      const sizeUsd = this.sizeUsdFor(pairId, solPx);
      const pairFloor = pairSettings(this.config, pair);
      const floorBps = pairFloor.minProfitBps;
      const minProfitUsd = pairFloor.minProfitUsd;
      for (const { combo, at } of combos.values()) {
        flat.push({
          pair: pairId, base: pair.base, quote: pair.quote,
          buyVenue: combo.buyVenue, sellVenue: combo.sellVenue,
          grossBps: combo.grossBps, netBps: combo.netBps, profitUsd: combo.profitUsd,
          costBps: combo.costBps ?? null,
          notionalUsd: combo.notionalUsd ?? null,
          minViableGrossBps: combo.minViableGrossBps ?? null,
          floorBps,
          minProfitUsd,
          // Reporting units: the same edge as an amount of the pair's own quote
          // asset, so the dashboard/Telegram never show a bps number. `profitUsd`
          // and `netBps` stay on the row because the execution math and the
          // adaptive-floor model read them.
          sizeUsd,
          // The size in the pair's own asset, taken from the SOL store rather
          // than re-derived from USD (which would show 0.100036 SOL after the
          // cents rounding) so the board reads exactly what was set.
          sizeQuote: quote === 'SOL'
            ? (Number(this.pairAmountsSol?.get(pairId)) || usdToQuote(sizeUsd, quote, solPx))
            : usdToQuote(sizeUsd, quote, solPx),
          profAmount: edgeInQuote(combo.netBps, sizeUsd, quote, solPx),
          profText: fmtQuote(edgeInQuote(combo.netBps, sizeUsd, quote, solPx), quote, { sign: combo.netBps > 0 }),
          floorAmount: edgeInQuote(floorBps, sizeUsd, quote, solPx),
          floorText: fmtQuote(edgeInQuote(floorBps, sizeUsd, quote, solPx), quote),
          // A pair the catalog knows cannot pay its own fixed cost can never be
          // "ready", whatever a single quote says — it is shown (so the reason
          // is visible) but ranked last and never auto-traded.
          meetsThreshold: combo.meetsThreshold && !pair.unprofitableReason,
          ageSec: Math.round((now - at) / 1000),
          tradeBlocked: Boolean(pair.unprofitableReason),
          blockedReason: pair.unprofitableReason ?? null,
          inRaw: combo.inRaw ?? combo.legA?.inAmount ?? null,
          midRaw: combo.midRaw ?? combo.legA?.outAmount ?? null,
          backRaw: combo.backRaw ?? combo.legB?.outAmount ?? null,
          buyPriceQuote: (() => {
            const q = Number(combo.legA?.inAmount), base = Number(combo.legA?.outAmount);
            const qScale = 10 ** (DECIMALS[pair.quote] ?? 9), bScale = 10 ** (DECIMALS[pair.base] ?? 9);
            return q > 0 && base > 0 ? (q / qScale) / (base / bScale) : null;
          })(),
          sellPriceQuote: (() => {
            const q = Number(combo.legB?.outAmount), base = Number(combo.legB?.inAmount);
            const qScale = 10 ** (DECIMALS[pair.quote] ?? 9), bScale = 10 ** (DECIMALS[pair.base] ?? 9);
            return q > 0 && base > 0 ? (q / qScale) / (base / bScale) : null;
          })(),
          legA: combo.legA, legB: combo.legB,
        });
      }
    }
    // Ranking that answers "what can I actually trade?": pairs blocked by their
    // own cost model sink to the bottom, then rows that clear their floor come
    // first. Previously the sort was net-bps-only, which parked a stable pair's
    // near-zero gross ("least bad") at the top of the board and handed it every
    // "best opportunity" pick — auto-plan, /buy, Force best trade.
    flat.sort((a, b) =>
      (Number(a.tradeBlocked) - Number(b.tradeBlocked))
      || (Number(b.meetsThreshold) - Number(a.meetsThreshold))
      || (b.netBps - a.netBps));
    // Mark the best row per pair so the dashboard can show one headline route
    // per pair instead of flooding the table with one pair's combos.
    const seen = new Set();
    for (const o of flat) {
      o.bestOfPair = !seen.has(o.pair);
      seen.add(o.pair);
    }
    return flat;
  }

  /** Largest size the wallet can actually fund for a pair (also caps config). */
  async _walletCapUsd(pair, solPrice) {
    const cfgCap = Number(this.config.maxTradeUsd) > 0 ? Number(this.config.maxTradeUsd) : Infinity;
    if (pair.quote !== 'SOL' || !solPrice) return cfgCap;
    const sol = await this._walletSol();
    if (sol === null || sol === undefined) return cfgCap;
    const affordable = this._walletAffordableUsd(sol, solPrice);
    return affordable == null ? cfgCap : Math.min(cfgCap, affordable);
  }

  /**
   * Suggest the size to trade for one pair.
   *
   * Quotes the SAME venue combo the scan loop currently rates best for that
   * pair at each rung of a USD ladder, then picks the rung that maximises
   * profit while still clearing the pair's floor. The suggestion is advisory:
   * nothing is applied to `pairAmounts` here — the dashboard/API caller decides
   * (see POST /api/pairs/:id/amount).
   *
   * Costs ~2 quote calls per rung, so it is throttled and single-flight.
   */
  async planSize(pairId, { ladder = null, maxRungs } = {}) {
    const pair = this.getPair(pairId);
    if (!pair) throw new Error(`Unknown pair ${pairId}`);
    if (this._planning) throw new Error('A size plan is already running — one at a time (it spends quote budget).');
    const solPrice = this._lastPrices?.[MINTS.SOL] ?? null;
    const priceUsd = this._lastPrices?.[MINTS[pair.base]] ?? (pair.base === 'USDC' || pair.base === 'USDT' ? 1 : null);
    if (!(priceUsd > 0)) throw new Error(`No USD price for ${pair.base} yet — run a scan first.`);

    // Plan the route the bot would actually take: the best combo it has priced.
    let bestKey = null;
    let bestNet = -Infinity;
    const combos = this._comboCache.get(pair.id);
    if (combos) {
      for (const [key, entry] of combos) {
        if (Number.isFinite(entry.combo.netBps) && entry.combo.netBps > bestNet) {
          bestNet = entry.combo.netBps;
          bestKey = key;
        }
      }
    }
    if (!bestKey) {
      const seen = (this.opportunities ?? []).find((o) => o.pair === pair.id);
      if (seen) bestKey = `${seen.buyVenue}|${seen.sellVenue}`;
    }
    if (!bestKey) throw new Error(`No priced combo for ${pair.id} yet — run a scan first.`);
    const [buyKey, sellKey] = bestKey.split('|');

    this._planning = true;
    try {
      const s = pairSettings(this.config, pair);
      const currentUsd = this.pairAmounts.get(pair.id) ?? this.config.tradeAmountUsd;
      // Hard cap: the wallet AND the USD band cap ($100 by default).
      const capUsd = Math.min(await this._walletCapUsd(pair, solPrice), this.sizeBand(solPrice).maxUsd);
      const rungs = buildLadder({
        ladder: this._bandLadder(ladder, solPrice),
        currentUsd,
        maxUsd: capUsd,
        maxRungs,
      });
      if (!rungs.length) {
        const band = this.sizeBand(solPrice);
        throw new Error(`No usable size rungs — this wallet cannot fund the ${band.minSol} SOL trade floor (cap $${Number(capUsd).toFixed(2)} vs a $${band.minUsd.toFixed(2)} floor).`);
      }
      const plan = await this.sizePlanner.plan({
        pair, buyKey, sellKey, priceUsd,
        floorBps: s.minProfitBps,
        minProfitUsd: s.minProfitUsd ?? this.config.minProfitUsd ?? 0,
        slippageBps: s.slippageBps,
        bufferBps: this.config.executionBufferBps,
        solPriceUsd: solPrice ?? 160,
        maxUsd: capUsd,
        ladder: rungs,
      });
      plan.currentSizeUsd = currentUsd;
      plan.quote = quoteAsset(pair);
      plan.solPriceUsd = solPrice ?? this.solPriceUsd();
      plan.capUsd = Number.isFinite(capUsd) ? Number(capUsd.toFixed(2)) : null;
      plan.minProfitUsd = s.minProfitUsd;
      const prev = this.sizePlans.get(pair.id);
      this.sizePlans.set(pair.id, plan);
      this._lastPlanAt = Date.now();
      if (!prev || prev.suggested?.sizeUsd !== plan.suggested?.sizeUsd || prev.reason !== plan.reason) {
        this.emit({ type: 'size-plan', pair: pair.id, plan });
      }
      return plan;
    } finally {
      this._planning = false;
    }
  }

  /**
   * Suggest the size for a DEX↔CEX spread (the other leg the bot trades).
   *
   * Both sides are MEASURED at each size, which is what makes the answer
   * different from the DEX round trip:
   *  - the DEX side is quoted at that size on Jupiter (pool impact included);
   *  - the CEX side walks the real Binance book for the same notional, so the
   *    average fill is used instead of the top-of-book price.
   * On top of that the round trip pays the fixed priority fees (falling in bps
   * as size rises) and the proportional taker fee.
   */
  async planCexSize(pairId, { ladder = null, maxRungs, depthLimit = 100 } = {}) {
    const pair = this.getPair(pairId);
    if (!pair) throw new Error(`Unknown pair ${pairId}`);
    if (this._planning) throw new Error('A size plan is already running — one at a time (it spends quote budget).');
    const opp = (this.cexOpportunities ?? []).find((c) => c.pair === pair.id);
    if (!opp) throw new Error(`No DEX↔CEX spread for ${pair.id} yet — run a scan first.`);
    const solPrice = this._lastPrices?.[MINTS.SOL] ?? null;
    const priceUsd = this._lastPrices?.[MINTS[pair.base]] ?? (opp.dexPx > 0 ? opp.dexPx : null);
    if (!(priceUsd > 0)) throw new Error(`No USD price for ${pair.base} yet — run a scan first.`);

    const symbol = `${pair.base}USDT`;
    const quoteStable = pair.quote === 'USDT' || pair.quote === 'USDC';
    const quoteUsd = quoteStable ? 1 : (this._lastPrices?.[MINTS[pair.quote]] ?? null);
    if (!(quoteUsd > 0)) throw new Error(`No USD price for ${pair.quote} to value the DEX leg.`);
    const feeBps = this.config.binance?.feeBps ?? 10;
    const baseMint = MINTS[pair.base];
    const quoteMint = MINTS[pair.quote];
    const s = pairSettings(this.config, pair);

    this._planning = true;
    try {
      const currentUsd = this.pairAmounts.get(pair.id) ?? this.config.tradeAmountUsd;
      const walletCap = await this._walletCapUsd(pair, solPrice);
      // Both inventories must exist: the wallet funds the DEX side, the Binance
      // account funds the CEX side. The smaller side is the real ceiling.
      const cexCap = await this._cexInventoryCapUsd(pair, opp.direction, priceUsd).catch(() => null);
      const capUsd = Math.min(walletCap, cexCap ?? Infinity, this.sizeBand(solPrice).maxUsd);
      if (!(capUsd > 0)) {
        throw new Error(opp.direction === 'buy-dex-sell-cex'
          ? `Binance holds no ${pair.base} to sell on the CEX leg — deposit ${pair.base} there (or the CEX leg cannot be funded at any size).`
          : 'Binance holds no free USDT to buy the CEX leg — deposit USDT there.');
      }
      const rungs = buildLadder({
        ladder: this._bandLadder(ladder, solPrice),
        currentUsd, maxUsd: capUsd, maxRungs,
      });
      if (!rungs.length) {
        const band = this.sizeBand(solPrice);
        throw new Error(`No usable size rungs — the smaller of wallet/Binance inventory caps the trade at $${Number(capUsd).toFixed(2)}, below the ${band.minSol} SOL ($${band.minUsd.toFixed(2)}) floor.`);
      }

      // MEASURE, at each size: the DEX price of that size and the CEX fill of
      // that size, then the edge between them (minus the proportional fee).
      const dexBuy = opp.direction === 'buy-dex-sell-cex';
      const quoteGross = async (sizeUsd) => {
        const baseQty = sizeUsd / priceUsd;
        const rawAmount = toRawAmount(baseMint, baseQty);
        if (!rawAmount || BigInt(rawAmount) <= 0n) return null;
        const q = await this.jupiter.quote({
          inputMint: baseMint, outputMint: quoteMint, amount: rawAmount, slippageBps: s.slippageBps,
        });
        if (!q) return null;
        const baseHuman = Number(BigInt(q.inAmount)) / 10 ** (DECIMALS[pair.base] ?? 6);
        const quoteHuman = Number(BigInt(q.outAmount)) / 10 ** (DECIMALS[pair.quote] ?? 6);
        if (!(baseHuman > 0)) return null;
        const dexPx = (quoteHuman * quoteUsd) / baseHuman;
        const book = await this.binance.depth(symbol, depthLimit);
        const walk = walkBook(dexBuy ? book.bids : book.asks, dexBuy ? 'sell' : 'buy', sizeUsd);
        if (!walk || !(walk.avgPx > 0)) return null;
        const edge = dexBuy
          ? ((walk.avgPx - dexPx) / dexPx) * 10_000   // buy on DEX, sell into the CEX bids
          : ((dexPx - walk.avgPx) / walk.avgPx) * 10_000; // buy the CEX asks, sell on DEX
        return edge - feeBps;
      };

      const plan = await this.sizePlanner.plan({
        pair, buyKey: null, sellKey: null, priceUsd,
        floorBps: this.config.binance?.minSpreadBps ?? 15,
        slippageBps: s.slippageBps,
        bufferBps: this.config.executionBufferBps,
        solPriceUsd: solPrice ?? 160,
        maxUsd: capUsd,
        ladder: rungs,
        quoteGross,
      });
      plan.leg = 'cex';
      plan.direction = opp.direction;
      plan.symbol = symbol;
      plan.feeBps = feeBps;
      plan.quote = quoteAsset(pair);
      plan.solPriceUsd = solPrice ?? this.solPriceUsd();
      plan.currentSizeUsd = currentUsd;
      plan.capUsd = Number.isFinite(capUsd) ? Number(capUsd.toFixed(2)) : null;
      plan.walletCapUsd = Number.isFinite(walletCap) ? Number(walletCap.toFixed(2)) : null;
      plan.cexCapUsd = cexCap == null ? null : Number(cexCap.toFixed(2));
      const key = `${pair.id}|cex`;
      const prev = this.sizePlans.get(key);
      this.sizePlans.set(key, plan);
      this._lastPlanAt = Date.now();
      if (!prev || prev.suggested?.sizeUsd !== plan.suggested?.sizeUsd || prev.reason !== plan.reason) {
        this.emit({ type: 'size-plan', pair: pair.id, plan });
      }
      return plan;
    } finally {
      this._planning = false;
    }
  }

  /**
   * USD ceiling implied by the Binance inventory this direction needs:
   * selling base on the CEX needs base held there, buying needs free USDT.
   * Returns null when balances cannot be read (no keys / bad permissions).
   */
  async _cexInventoryCapUsd(pair, direction, priceUsd) {
    if (!this.binance.configured) return null;
    const sellBaseOnCex = direction === 'buy-dex-sell-cex';
    if (sellBaseOnCex) {
      const qty = await this.binance.liveFree(pair.base);
      if (!Number.isFinite(qty)) return null;
      return qty * priceUsd;
    }
    const usdt = await this.binance.liveFree('USDT');
    if (!Number.isFinite(usdt)) return null;
    return usdt;
  }

  /**
   * Would a trade in this pair have to CREATE its token account?
   *
   * Returns `true` when the wallet owns no account for the base mint (the swap
   * will pay ~0.00204 SOL of rent to create one), `false` when it already does,
   * and `null` when it cannot be checked (no keypair / RPC unavailable) — in
   * which case the gate charges nothing rather than inventing a cost.
   */
  async _pairNeedsAta(pair) {
    const mint = MINTS[pair.base];
    if (!mint || !this.config.keypair || !this.executor?.connection) return null;
    const now = Date.now();
    const hit = this._ataCache.get(pair.id);
    if (hit && now - hit.at < 120_000) return hit.needs;
    const accounts = await this.executor.connection.getTokenAccountsByOwner(
      this.config.keypair.publicKey.toBase58(), mint);
    const needs = !(Array.isArray(accounts) && accounts.length);
    this._ataCache.set(pair.id, { at: now, needs });
    return needs;
  }

  /**
   * SNIPE GATE — the last thing an AUTOMATIC trade must pass, on a quote taken
   * milliseconds ago.
   *
   * The scan runs a cycle ahead of the trade and is allowed to be optimistic:
   * it prices one route, reports it, and moves on. Firing money at that number
   * is what produced losing auto trades — the spread had decayed, or the size
   * was too small for its own fixed costs. So the executor re-quotes the route
   * and this gate decides, on THAT quote:
   *
   *  1. the fresh net edge clears the pair's adaptive floor AND the absolute
   *     `AUTO_MIN_NET_BPS` bar;
   *  2. the fresh profit in dollars clears `AUTO_MIN_NET_USD` (a positive 4 bps
   *     on a $5 trade is $0.002, which is not a trade);
   *  3. the edge has not decayed more than `SNIPE_MAX_EDGE_DECAY_BPS` since the
   *     scan rated it — past that the opportunity is gone, not merely smaller.
   *
   * Everything here is measured on the fresh quote, with fees at the live SOL
   * price and the token-account rent charged only if it is really about to be
   * paid (`_pairNeedsAta`). Manual trades are deliberately not gated: the
   * operator asked for that trade.
   */
  _snipeGate({ pair, ev, scannedNet = null, floor = null }) {
    const s = pairSettings(this.config, pair);
    const bar = Math.max(
      Number.isFinite(floor) ? Number(floor) : (pair?._adaptiveMinBps ?? s.minProfitBps),
      Number(this.config.autoMinNetBps ?? 0),
    );
    const reasons = [];
    if (!Number.isFinite(ev?.netBps)) {
      reasons.push('the fresh quote has no usable net edge');
    } else {
      if (ev.netBps < bar) {
        reasons.push(`fresh net ${ev.netBps.toFixed(1)} bps is under the ${bar.toFixed(1)} bps auto floor`);
      }
      const minUsd = Number(this.config.autoMinNetUsd ?? 0);
      if (Number.isFinite(ev.profitUsd) && ev.profitUsd < minUsd) {
        // Sign before the currency symbol ("-$0.0275", not "$-0.0275"): the
        // refusal is the number an operator reads first, live and in a replay.
        const usd = Number(ev.profitUsd);
        const shown = usd < 0 ? `-$${Math.abs(usd).toFixed(4)}` : `$${usd.toFixed(4)}`;
        reasons.push(`fresh profit ${shown} is under the $${minUsd} auto floor`);
      }
      const decay = Number(this.config.snipeMaxEdgeDecayBps ?? 0);
      if (decay > 0 && Number.isFinite(scannedNet) && (Number(scannedNet) - ev.netBps) > decay) {
        reasons.push(`edge decayed ${(Number(scannedNet) - ev.netBps).toFixed(1)} bps since the scan (max ${decay})`);
      }
    }
    return {
      ok: reasons.length === 0,
      reasons,
      floor: bar,
      netBps: Number.isFinite(ev?.netBps) ? ev.netBps : null,
      profitUsd: Number.isFinite(ev?.profitUsd) ? ev.profitUsd : null,
      costBps: Number.isFinite(ev?.costBps) ? ev.costBps : null,
      // Charged rent is already inside `ev.costBps`; surfaced so a rejected
      // trade can say "most of that cost is a one-off account creation".
      needsAta: Boolean(ev?.needsAta),
      rentUsd: Number.isFinite(ev?.rentUsd) ? ev.rentUsd : 0,
    };
  }

  /**
   * Opportunistic auto-planning: keep a live size suggestion for the best
   * opportunity without letting it crowd the scan cadence (throttled to
   * `PLAN_EVERY_SEC`, single-flight, skipped while stopped).
   */
  _maybeAutoPlan(flat) {
    const everySec = Number(this.config.planEverySec ?? 0);
    if (!(everySec > 0) || this._planning || !this.running) return;
    // A plan spends ~2 quotes per ladder rung out of the SAME paced budget the
    // scan and the executor use, so it must never start on top of either: the
    // old behavior let an auto-plan eat the quotes a fresh signal needed.
    if (this.scanning || this._tradeLock || this._sweep) return;
    if (Date.now() - this._lastPlanAt < everySec * 1000) return;
    // Never spend a plan on a pair that cannot pay at any size: it would just
    // publish a "no size pays" verdict for a pair that can never trade. An
    // auto-retired pair is exactly that verdict already reached, and a plan
    // spends ~2 quotes per rung out of the same budget the scan needs.
    const usable = flat.filter((o) => !o.tradeBlocked && !this._isRetired(o.pair));
    const target = usable.find((o) => o.meetsThreshold) ?? usable[0];
    if (!target) return;
    // Claim the slot BEFORE the async work, and keep it on failure. The old code
    // zeroed `_lastPlanAt` so a failed plan "would not burn the whole window",
    // which meant a plan that cannot succeed at ANY size — a wallet below the band
    // floor, a Binance leg with no inventory — was retried on every 10s scan and
    // published a fresh `size-plan-error` each time (~8.6k identical events a day,
    // burying the log and failing the deploy check that requires an error-free
    // loop). Retrying a funding problem at scan cadence cannot fix it; the next
    // PLAN_EVERY_SEC window can.
    this._lastPlanAt = Date.now();
    this.planSize(target.pair).then(() => {
      this._lastPlanError = null; // a good plan clears the block
      this._planBlocked = null;
    }).catch((e) => {
      const msg = String(e.message || e).slice(0, 160);
      // The reason is kept in /api/state (planner.blocked) so the dashboard can
      // show it continuously, and the event fires only when the reason CHANGES: a
      // standing block is one fact, not one event per cycle.
      this._planBlocked = { pair: target.pair, error: msg, at: Date.now() };
      if (this._lastPlanError !== msg) {
        this._lastPlanError = msg;
        this.emit({ type: 'size-plan-error', pair: target.pair, error: msg });
      }
    });
  }

  /**
   * One scan cycle. Prices a budget-sized slice of the venue matrix — enough
   * to be a real scan, small enough to finish inside the interval, so every
   * tick reports success whether or not anything clears the profit floor.
   */
  async scanOnce({ full = false } = {}) {
    if (this.scanning) return null;
    this.scanning = true;
    // Rotation cycle counter: every 4th cycle may spend one slot on a deeper
    // venue round instead of a primary combo (see _pickRotationJob).
    this._scanCycleCount = (this._scanCycleCount ?? 0) + 1;
    this._sweep = full
      ? { mode: 'sweep', startedAt: nowIso(), done: 0, total: 0, pair: null, abort: false }
      : null;
    const results = [];
    try {
      const enabled = this.config.pairs.filter((p) => this.enabledPairs.has(p.id));
      // Cycle telemetry: the dashboard shows which pair is being scanned so a
      // slow (rate-limited) cycle is observable instead of looking hung.
      this._cycle = { startedAt: nowIso(), pair: null, pairsDone: 0, pairsTotal: enabled.length };
      // Refresh per-pair adaptive floors from memory (they evolve as trades land).
      for (const p of enabled) {
        const base = p.minProfitBps ?? this.config.minProfitBps;
        const adaptive = this.memory.adaptiveMinBps(p.id, base);
        if (adaptive !== p._adaptiveMinBps) {
          p._adaptiveMinBps = adaptive;
          this.emit({ type: 'threshold-updated', pair: p.id, minProfitBps: Number(adaptive.toFixed(1)) });
        }
      }
      // Budget-rotated scan: price the next few combos from the breadth-first
      // job list instead of sweeping every pair × venue. A full sweep needs
      // ~100+ quotes, which at the pacing rate takes MINUTES — longer than any
      // sane interval, and the reason the loop used to look "hung". Spending
      // only the per-cycle budget keeps every tick a real, completed scan, so
      // success never depends on beating the profit floor.
      const jobs = this._scanJobs(enabled, { full });
      this._scanJobsTotal = jobs.length;
      // `full` = the dashboard's "Scan now" sweep: afford EVERY combo once
      // instead of one rotation slice, bounded by a wall-clock cap so a
      // throttled key can never hang. The rotating loop keeps the small
      // per-cycle budget so each tick still completes inside the interval.
      const quotes = full ? jobs.length * 2 + 2 : this._quotesPerCycle();
      const deadline = Date.now() + (full
        ? Math.max(5_000, (this.config.sweepMaxSec ?? 120) * 1000)
        : this._cycleBudgetMs());
      if (this._sweep) { this._sweep.total = jobs.length; this._sweep.quotes = quotes; }
      // Bounded by BOTH the quote budget and a wall-clock deadline: per-quote
      // HTTP latency varies, so a count-only budget can still overrun. Always
      // takes at least one combo, so no cycle is ever empty.
      const picked = [];
      let spent = 0;
      // Each job is a full venue ladder, so the budget is spent per LADDER now,
      // not per combo. The picker still gets the whole cycle budget so it can
      // rank by staleness.
      const jobCost = (j) => (Number(j?.cost) > 0 ? Number(j.cost) : 2);
      do {
        if (!jobs.length) break;
        // While sweeping, walk the staleness-ordered list once from the top
        // (that IS the fair order) and keep the rotation cursor put. The
        // rotating loop picks by PRIORITY instead (see _pickRotationJob).
        const job = full ? jobs[picked.length] : this._pickRotationJob(jobs, picked);
        if (!job) break;
        picked.push(job);
        // A graceful cap well before the deadline: stop starting new ladders in
        // the last second so the cycle always finishes and reports.
        if (full && (picked.length % 2 === 0) && Date.now() > deadline - 1_000) break;
        spent += jobCost(job);
      } while (spent + jobCost(jobs[0]) <= quotes && Date.now() < deadline && !(this._sweep?.abort));

      // One price call for all base mints -> convert the user's USD amount per
      // pair into raw token units. Bounded to the pairs THIS cycle will quote:
      // the old full-catalog loop did a wallet/RPC lookup per pair (up to 30)
      // on EVERY cycle, which alone could outlast the interval.
      try {
        const baseMints = [...new Set(enabled.map((p) => MINTS[p.base]).filter(Boolean))];
        const prices = await this.jupiter.prices([...new Set([...baseMints, MINTS.SOL])]);
        this._lastPrices = prices;
        // Age of this snapshot is what the price feed's staleness guard reads:
        // "fresh" must mean fetched recently, not "some cycle happened once".
        this._lastPricesAt = Date.now();
        this._recordPriceSeries(prices);
        const solPrice = prices[MINTS.SOL];
        // Hand the LIVE price to the cost model: fees are paid in SOL, so a
        // stale reference price makes every "net bps" on the board wrong by the
        // same ratio (the old model hardcoded $160 while SOL traded near $105).
        if (solPrice > 0) this.config.solPriceUsd = solPrice;
        // The per-pair size is stored in USD — the operator's number, and stable —
        // so each cycle only re-states its SOL mirror at the price just learned,
        // the unit the DEX leg has to be handed.
        this._syncAmounts(solPrice);
        for (const p of [...new Set(picked.map((j) => j.pair))]) {
          const price = prices[MINTS[p.base]];
          if (price > 0) {
            const want = this.pairAmounts.get(p.id) ?? this.config.tradeAmountUsd;
            const eff = await this.effectiveAmountUsd(p, want, solPrice);
            this.config.pairRawAmounts = {
              ...this.config.pairRawAmounts,
              [p.id]: eff / price,
            };
            // The ladder spends the QUOTE asset (SOL) and receives it back, so
            // it needs the size in the quote asset too, restated at this cycle's
            // price. One size, both mirrors — the scan cannot drift from the
            // size the executor will use.
            if (solPrice > 0) {
              this.config.pairQuoteRawAmounts = {
                ...(this.config.pairQuoteRawAmounts ?? {}),
                [p.id]: p.quote === 'SOL' ? eff / solPrice : eff,
              };
            }
          }
        }
      } catch { /* fall back to raw defaults */ }
      this._lastCombosThisCycle = picked.length;
      this._cycle = {
        startedAt: nowIso(), pair: null, pairsDone: 0, pairsTotal: picked.length,
        quotesPerCycle: quotes, combosThisCycle: picked.length, jobsTotal: jobs.length, cursor: this._scanCursor,
        mode: full ? 'sweep' : 'rotate',
      };
      // The picking loop above runs synchronously, so the wall-clock deadline
      // can only bite HERE, between quotes: without this check a full sweep
      // would price every combo it picked however long that takes (measured:
      // 94 combos / ~240s) and SWEEP_MAX_SEC would be a lie.
      let stoppedEarly = false;
      for (const job of picked) {
        if (Date.now() > deadline || this._sweep?.abort) {
          stoppedEarly = true;
          break;
        }
        const pair = job.pair;
        const savedTradeAmount = this.config.tradeAmountUsd;
        // Notional for threshold math must cover both DEX venues AND the CEX
        // reference (rawAmount drives both quote and Binance notional).
        const want = this.pairAmounts.get(pair.id) ?? savedTradeAmount;
        this.config.tradeAmountUsd =
          await this.effectiveAmountUsd(pair, want, this._lastPrices?.[MINTS.SOL] ?? null) ?? want;
        try {
          if (this._cycle) this._cycle.pair = pair.id;
          if (this._sweep) { this._sweep.pair = pair.id; this._sweep.done = this._cycle?.pairsDone ?? this._sweep.done; }
          // THE SNIPE: price this token on every DEX stack, then buy on the
          // cheapest and sell on the richest. Every scan that reaches a pair
          // covers the whole venue ladder — there is no "the rotation only got
          // to combo 0 today" any more.
          const ladder = await this.scanner.scanLadder(pair, { maxQuotes: job.cost });
          // Liveness: a quote that returned (or failed) is forward progress,
          // so a slow cycle can never be mistaken for a hung loop.
          this._lastProgressAt = Date.now();
          if (!ladder) {
            // A nil result (fewer than two venues could price the token) is a
            // failed attempt too: it must not leave freshness frozen, or the
            // cursor re-picks the same pair every single cycle.
            this._registerScanFailure(pair, new Error(`no cross-DEX ladder — ${this.scanner.lastError ?? 'fewer than two venues quoted'}`));
          }
          if (ladder) {
            const r = this._rememberLadder(pair, ladder);
            if (r) {
              results.push(r);
              // Keep the quote's timestamp: the CEX leg refuses to compare a DEX
              // price that is older than `CEX_MAX_QUOTE_AGE_SEC` against a live
              // Binance book (a stale price is not an arbitrage).
              this._lastScanByPair.set(pair.id, { ...r, at: Date.now() });
            }
          }
          if (this._cycle) this._cycle.pairsDone++;
        } catch (err) {
          // A failed quote still counts as an ATTEMPT. The rotation orders
          // pairs by staleness, so a pair whose quote keeps failing used to
          // stay "never scanned", get picked again on EVERY cycle and pin the
          // whole rotation (measured live: one broken mint held the cursor at
          // job 0 for minutes while every other pair aged out and went red —
          // the board looked like a wall of stale negatives with zero
          // opportunities, purely because nothing else was being priced).
          this._registerScanFailure(pair, err);
          this.emit({ type: 'scan-error', pair: pair.id, error: String(err.message || err).slice(0, 160) });
        } finally {
          this.config.tradeAmountUsd = savedTradeAmount;
        }
      }
      // Honest accounting: a capped sweep says how much of the board it covered.
      // Only a sweep may SET it — a normal tick keeps the previous result, so
      // "Scan now" leaves a readable outcome on the dashboard instead of having
      // it wiped by the very next rotation tick.
      if (full) {
        this._lastSweep = {
          at: nowIso(),
          priced: this._cycle?.pairsDone ?? 0,
          picked: picked.length,
          total: jobs.length,
          capReached: stoppedEarly || picked.length < jobs.length,
          cancelled: Boolean(this._sweep?.abort),
          maxSec: this.config.sweepMaxSec ?? 120,
        };
      }
      if (this._cycle) this._cycle.capReached = stoppedEarly || picked.length < jobs.length;
    } finally {
      this.scanning = false;
      this._cycle = null;
      this._sweep = null;
    }
    this.stats.scans++;
    this._scanCount++;
    this.stats.apiCalls = this.jupiter.scanCount;
    // The dashboard, CEX eval and execution all read the WHOLE picture, so
    // build `flat` from the combo cache (every known pair), not just this
    // cycle's few fresh combos. Each row carries `ageSec`.
    const flat = this._flatFromCache();
    this.opportunities = flat;
    this.stats.opportunitiesSeen += flat.filter((o) => o.meetsThreshold).length;
    this.emit({ type: 'scan-complete', at: nowIso(), count: flat.length, updated: results.length, best: flat[0] ?? null });
    // Keep a fresh size suggestion for the best opportunity (throttled; never
    // blocks the loop, and never touches the quote budget the scan needs first).
    this._maybeAutoPlan(flat);

    // --- CEX reference scan (Binance book tickers, 1 batched call) ---
    // NOTE: `enabled` is scoped inside the try block above, so recompute it here.
    try {
      const enabled = this.config.pairs.filter((p) => this.enabledPairs.has(p.id));
      await this._scanCex(enabled);
      // A working CEX scan clears any outage flag (and reports the recovery).
      this._healthOk('cex');
    } catch (e) {
      const msg = `CEX: ${String(e.message || e).slice(0, 140)}`;
      // A CEX reference outage must not mark the independent DEX scan as
      // failed. scan-complete has already published the DEX snapshot above;
      // scan-error is reserved for failures that invalidate that composite
      // scan and makes the worker's last_scan_ok flag false. Clear the old CEX
      // rows so the dashboard cannot present stale Binance prices as current.
      this.cexOpportunities = [];
      this.emit({ type: 'scan-warning', error: msg, subsystem: 'cex' });
      // Track the CEX outage independently for operator health/alerts.
      this._healthFail('cex', msg);
    }

    // --- Cross-venue CEX sweep + DEX pool discovery ---
    // Both throttle themselves (`cexArb.everySec` / `discovery.everySec`), so a
    // 10s cycle only performs one when its own timer is due. Tracked as its OWN
    // health kind: a blocked egress region that kills all seven venue calls is a
    // different failure from a dead DEX scan, and reporting one as the other is
    // how the last outage stayed invisible to Telegram.
    //
    // FIRED AND FORGOTTEN. The CEX sweep pulls megabytes of ticker books and
    // the DexScreener sweep pulls a page per mint; awaiting them inside the
    // trading cycle meant a slow or blocked venue could stretch a 10s tick
    // into a minute, starving the DEX rotation (the only path that makes money)
    // on a research surface. They are read-only, so they run in the background
    // and the cycle never waits for them. Each keeps its own single-flight guard
    // inside the task, so a slow sweep cannot stack.
    (() => {
      const enabled = this.config.pairs.filter((p) => this.enabledPairs.has(p.id));
      this._background('cex-arb', async () => {
        await this._scanCexArb(enabled);
        await this._refreshDexDiscovery(enabled);
        this._healthOk('cex-arb');
      }, (e) => {
        const msg = `CEX–CEX/DEX pools: ${String(e.message || e).slice(0, 140)}`;
        this.emit({ type: 'scan-error', error: msg });
        this._healthFail('cex-arb', msg);
      });
    })();

    // ---- External signal provider (CoinGecko) ----
    // Throttled by its own cadence (SIGNALS_EVERY_SEC) and never allowed to
    // fail the cycle: a signal is a hint about WHICH pair to price first, so a
    // provider outage costs priority, not a trade. Also backgrounded: a
    // provider that answers slowly must not hold the DEX rotation hostage.

    // ---- Pool deposit polling (multi-user) ----
    // Throttled by POOL_POLL_SEC and guarded against overlap; failures are
    // surfaced as events instead of ever breaking the scan loop.
    if (this.pool && !this._poolPolling
      && Date.now() - this._poolPollAt >= (this.config.pool?.pollSec ?? 60) * 1000) {
      this._poolPollAt = Date.now();
      this._poolPolling = true;
      this._pollPool()
        .catch((e) => this.emit({ type: 'pool-error', error: String(e.message || e).slice(0, 160) }))
        .finally(() => { this._poolPolling = false; });
    }


    const best = flat.find((o) => o.meetsThreshold);
    // projections and the /buy hint. Rate-limited to one alert / 10 min.
    // Auto mode executes the best immediately as before; manual mode is told
    // it can fire /buy.
    const readyAll = flat.filter((o) => o.meetsThreshold);
    if (readyAll.length && !this._tradeLock) {
      // Per-pair DEX signal — the DEX leg's mirror of the CEX signal below:
      // one message the moment a pair clears its own floor (rate-limited to
      // 1 / pair / 10 min), stating the route, the USD-first net and whether
      // auto mode is about to fire it. The ready-digest below stays the every-
      // 10-min summary; this is the actionable per-pair alert an operator can
      // act on (or watch auto-execution act on).
      for (const o of readyAll.slice(0, 6)) {
        const dexKey = `${o.pair}:dex`;
        if (Date.now() - (this._dexAlertAt.get(dexKey) ?? 0) <= 10 * 60_000) continue;
        this._dexAlertAt.set(dexKey, Date.now());
        const dexSizeUsd = o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd;
        const dexQuote = o.quote ?? quoteAsset(o.pair);
        const solPx = this.solPriceUsd();
        const dexReserve = this._gasReserveSol(solPx);
        const dexWalletNeed = dexQuote === 'SOL' && solPx > 0
          ? (dexSizeUsd / (solPx * Math.max(0.01, this.walletFraction())) + dexReserve).toFixed(4) + ' SOL incl. reserve'
          : usdToQuote(dexSizeUsd, dexQuote, solPx).toFixed(6) + ' ' + dexQuote + ' + ' + dexReserve.toFixed(4) + ' SOL gas';
        if (this.config.telegramScanNotifications) this.telegram.sendMarket(tgMessage.dexSignal({
          pair: o.pair, buyVenue: o.buyVenue, sellVenue: o.sellVenue,
          quote: dexQuote,
          profitText: o.profText ?? '—', profitQuote: o.profAmount ?? null,
          profitUsd: Number.isFinite(o.profitUsd) ? o.profitUsd : null,
          sizeUsd: dexSizeUsd,
          sizeQuote: usdToQuote(dexSizeUsd, dexQuote, solPx),
          walletNeed: dexWalletNeed,
          walletBalance: this._walletSolCache == null ? null : Number(this._walletSolCache).toFixed(4) + ' SOL',
          floorText: o.floorText ?? null,
          executing: this.autoTrade && !!this._autoPick?.pair && o.pair === this._autoPick.pair,
          // The order itself: tokens to buy on one venue and sell on the other,
          // sized so this route nets the target dollar.
          plan: this._dollarPlan({ ...o, sizeUsd: dexSizeUsd }),
        }));
      }
      const key = 'tg:ready-digest';
      if (this.config.telegramScanNotifications && Date.now() - (this._tgReadyAlertAt ?? 0) > 10 * 60_000) {
        this._tgReadyAlertAt = Date.now();
        const tgRows = this._tgPairsData();
        this.telegram.send(tgMessage.readyPairs({
          // Use the same funding calculation as the CEX↔DEX price table so
          // every profitable DEX opportunity states its own wallet requirement.
          items: tgRows.items,
          best: {
            pair: best.pair, quote: best.quote ?? quoteAsset(best.pair),
            profitText: best.profText ?? '—', floorText: best.floorText ?? null,
            profitQuote: best.profAmount ?? null,
            profitUsd: Number.isFinite(best.profitUsd) ? best.profitUsd : null,
            sizeQuote: usdToQuote(best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd, best.quote ?? quoteAsset(best.pair), this.solPriceUsd()),
            sizeUsd: best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd,
            plan: this._dollarPlan({ ...best, sizeUsd: best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd }),
          },
          cexNote: (this.cexOpportunities ?? []).filter((c) => c.meetsThreshold).slice(0, 1)
            .map((c) => `${c.pair} ${c.profText ?? '—'} (${c.direction === 'buy-dex-sell-cex' ? 'DEX→Binance' : 'Binance→DEX'})`)[0] ?? null,
          matrixNote: this._tgMatrixNote(),
          marketRows: tgRows.marketRows,
        }), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
      }
      if (this.autoTrade && readyAll.length) {
        // ONE pair at a time, paid from the same wallet. The picker re-reads the
        // balance at fire time and hands back only rows it can fund; the scan
        // loop never awaits the trade itself (a trade must not stall the
        // scanner), so the flag stops the next cycle from starting a second
        // pick while this one is still resolving.
        if (!this._autoPickRunning) {
          this._autoPickRunning = true;
          this._pickWalletTrade(readyAll, this._lastPrices?.[MINTS.SOL] ?? null)
            .then((pick) => {
              this._autoPick = {
                at: nowIso(),
                pair: pick.row ? pick.row.pair : null,
                sizeUsd: pick.sizeUsd ?? null,
                affordableUsd: pick.affordableUsd ?? null,
                ready: readyAll.length,
                fits: pick.fits ?? 0,
                reason: pick.reason ?? null,
              };
              if (!pick.row) {
                // A funding verdict repeats every cycle; one event per 5 min is
                // enough to answer "why is it not trading" without burying the
                // log for hours.
                if (pick.reason && Date.now() - (this._autoPickAlertAt ?? 0) > 5 * 60_000) {
                  this._autoPickAlertAt = Date.now();
                  this.emit({
                    type: 'auto-trade-skip', reason: pick.reason,
                    ready: readyAll.length, affordableUsd: pick.affordableUsd ?? null,
                  });
                }
                return null;
              }
              return this.executeOpportunity(pick.row, { auto: true });
            })
            .catch((e) => this.emit({ type: 'trade-error', error: String(e.message || e).slice(0, 200) }))
            .finally(() => { this._autoPickRunning = false; });
        }
      }
    } else if (!readyAll.length) {
      // ---- Liveness report ----
      // `tgMessage.noPairs` was defined but never sent, so whenever nothing
      // cleared its floor the channel went completely silent: hours of scanning
      // is indistinguishable from a dead process, and the operator cannot tell
      // "no edge in this market" from "the loop stopped". On the digest cadence
      // the bot now states what it sees. Nothing is invented: the best measured
      // route is reported even when it is negative, with its floor next to it.
      const digestMin = Number(this.config.telegramDigestMin ?? 15);
      if (this.config.telegramScanNotifications && digestMin > 0 && this.telegram?.configured
        && Date.now() - (this._tgNoPairsAt ?? 0) >= digestMin * 60_000) {
        this._tgNoPairsAt = Date.now();
        const d = this._tgPairsData();
        const combos = [...(this._comboCache?.values() ?? [])]
          .reduce((n, m) => n + (m?.size ?? 0), 0);
        this.telegram.send(tgMessage.noPairs({
          best: d.best,
          cexNote: d.cexNote,
          matrixNote: d.matrixNote,
          scan: `scanning ${this.enabledPairs.size} pairs · ${flat.length} routes priced`
            + ` · ${combos} combos cached · up ${Math.round(process.uptime() / 60)}m`,
          marketRows: d.marketRows,
        }), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
      }
    }
    this._persist();
    return flat;
  }

  /** Pool address the ledger watches (signer wallet, or watch-only address). */
  poolAddress() {
    return this.config.keypair ? this.config.keypair.publicKey.toBase58() : (this.config.walletAddress || null);
  }  /**
   * One deposit poll: walk new signatures, credit memo-matched transfers at a
   * NAV that INCLUDES them (wallet SOL + token inventory at the current price,
   * so a just-arrived deposit is priced into shares, not minted against the
   * pre-deposit NAV).
   */
  async _pollPool() {
    if (!this.pool) return null;
    const addr = this.poolAddress();
    if (!addr) return null;
    const conn = new Connection(this.config.rpcUrl);
    const res = await scanDeposits(conn, this.pool, {
      poolAddress: addr,
      solPriceUsd: this.solPriceUsd(),
      getNavUsd: () => this._poolNavUsd(conn, addr),
    });
    for (const c of res.credited) {
      this.emit({ type: 'pool-deposit', code: c.code, usd: c.usd, sol: c.sol, shares: c.shares, signature: c.signature });
    }
    for (const row of res.pending) {
      this.emit({ type: 'pool-pending', signature: row.signature, sol: row.sol, memo: row.memo });
    }
    // SOLVENCY, not a NAV rewrite. The pool's NAV is a BOOK (capital + the
    // profit the bot assigned trade by trade), so the wallet's live value is
    // never pushed into the ledger — that was exactly what made the pool's
    // "profit" disagree with the bot's. The wallet number is still read every
    // poll, but only to answer the question that matters: is the wallet still
    // holding the members' money? A deficit is an operator alert, never a
    // silent change to the books.
    try {
      const walletUsd = await this._poolNavUsd(conn, addr);
      if (Number.isFinite(walletUsd)) {
        this._poolWalletUsd = walletUsd;
        this._poolWalletAt = Date.now();
        const nav = this.pool.data.navUsd;
        const gap = walletUsd - nav;
        if (gap < -1) {
          this.emit({
            type: 'pool-warning',
            error: `wallet holds $${walletUsd.toFixed(2)} but the pool's NAV is $${nav.toFixed(2)} — $${(-gap).toFixed(2)} short`,
          });
        }
      }
    } catch (e) {
      this.emit({ type: 'pool-error', error: `nav: ${String(e.message || e).slice(0, 120)}` });
    }
    return res;
  }

  /**
   * Pool NAV = wallet value INCLUDING any deposit that already landed: SOL at
   * the scan price + USDC/USDT at $1 (quotePriceUsd), so the pool price is
   * never inflated by revaluing stables at the SOL price (a SOL-only NAV
   * under-priced a USDC/USDC pair). Shared by the 60s poller and the Helius
   * webhook so both mint at the identical valuation.
   */
  async _poolNavUsd(conn, addr) {
    const solPx = this.solPriceUsd();
    const owner = (this.config.keypair ?? { publicKey: new PublicKey(this.config.walletAddress) }).publicKey.toBase58();
    let sol = 0;
    let usdc = 0;
    let usdt = 0;
    try {
      sol = Number((await conn.getBalance(addr)) / 1e9);
    } catch { /* wallet may be watch-only */ }
    for (const mint of [MINTS.USDC, MINTS.USDT]) {
      try {
        const accs = await conn.getTokenAccountsByOwner(owner, mint);
        for (const a of accs) {
          const amt = Number(a.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0);
          if (mint === MINTS.USDC) usdc += amt;
          else if (mint === MINTS.USDT) usdt += amt;
        }
      } catch { /* not fatal — skip missing asset */ }
    }
    this.noteWalletSol(sol);
    return sol * solPx + usdc + usdt;
  }

  /**
   * Ledger-vs-bot profit reconciliation: what the pool books say the pool has
   * retained beyond capital in/cash out, next to the bot's own realized figure
   * (on-chain SOL deltas × the current price). Both numbers come from raw
   * bookkeeping, so any drift between them is visible instead of silent.
   *
   * @returns {object|null} reconcile() view, or null when the pool is off
   */
  poolReconcile() {
    if (!this.pool) return null;
    const price = this.solPriceUsd();
    const realizedUsd = Number.isFinite(Number(price)) && Number(price) > 0
      ? (Number(this.stats?.realizedSol) || 0) * Number(price)
      : null;
    // `assignedUsd` is the bot's own figure — the profit it booked into the
    // pool. It must equal the ledger's `profitUsd`; `driftUsd` is the
    // difference, and it is 0 unless something wrote to the books behind the
    // ledger's back.
    const assignedUsd = Number(this.stats?.assignedProfitUsd) || 0;
    return this.pool.reconcile({ realizedUsd, assignedUsd });
  }

  /**
   * A trade's REALIZED profit in USD — the number that goes into the members'
   * books.
   *
   * The DEX leg's P&L is the on-chain SOL delta (already net of gas, fees and
   * rent). The CEX leg's P&L lives on Binance, so the two legs are combined
   * here: the CEX leg is worth what Binance actually filled (`executedQuote`),
   * and the DEX leg is worth what it actually returned (`dexLegUsd`). Without
   * this, a DEX↔CEX trade would book only the gas as a "loss" and the pool's
   * profit would drift away from the bot's by the whole CEX edge.
   *
   * @param {object} record a trade record
   * @returns {number|null} realized profit in USD, or null when unmeasurable
   */
  _tradeRealizedUsd(record) {
    const solPx = this.solPriceUsd();
    const sol = Number(record?.realizedSol);
    if (!Number.isFinite(sol)) return null;
    const dexSolUsd = sol * solPx;
    if (!record?.cexFill) return dexSolUsd; // pure DEX trade: the SOL delta IS the P&L
    const cexUsd = Number(record.cexLegUsd) || 0;
    const dexUsd = Number(record.dexLegUsd) || 0;
    const quote = record.quote ?? quoteAsset(record.pair ?? '');
    if (record.direction === 'buy-dex-sell-cex') {
      // Bought the base on the DEX, sold it on Binance: P&L = CEX proceeds −
      // DEX spend − gas. The SOL delta already carries the gas (and the SOL
      // side of the DEX leg), so only a stable-quoted leg needs the correction.
      return dexSolUsd + cexUsd - (quote === 'SOL' ? 0 : dexUsd);
    }
    // Bought the base on Binance, sold it on the DEX: P&L = DEX proceeds − CEX
    // spend − gas.
    return dexSolUsd - cexUsd + (quote === 'SOL' ? 0 : dexUsd);
  }

  /**
   * Book a finished trade: update the bot's own counters AND assign the SAME
   * realized profit to the member pool. One number feeds both, so the pool's
   * profit and the bot's profit cannot disagree.
   */
  _bookProfit(record) {
    const usd = this._tradeRealizedUsd(record);
    if (usd == null) return null;
    this.stats.realizedProfitUsd = Number(((Number(this.stats.realizedProfitUsd) || 0) + usd).toFixed(8));
    if (this.pool) {
      try {
        this.pool.assignProfit({
          usd,
          pair: record.pair ?? null,
          ref: record.id ?? null,
          kind: 'trade',
        });
        // Read the ledger back: the bot's counter is the ledger's number, so
        // the two are identical even if a rounding rule ever differs.
        this.stats.assignedProfitUsd = Number(this.pool.data.profitUsd) || 0;
        this.emit({
          type: 'pool-profit',
          usd: Number(usd.toFixed(8)),
          pair: record.pair ?? null,
          navUsd: this.pool.data.navUsd,
          sharePrice: this.pool.sharePrice(),
        });
      } catch (e) {
        this.emit({ type: 'pool-error', error: `assign profit: ${String(e.message || e).slice(0, 160)}` });
      }
    }
    return usd;
  }

  /**
   * Instant confirmation: one Helius ENHANCED webhook delivery (POST
   * /hooks/helius). Same credit rules as the poller — known memo-code mints
   * shares at NAV-including-the-deposit, anything else parks visibly — and
   * idempotent against it via the ledger's seen-signature ring, so a webhook
   * and the 60s poll observing the same transfer credit it exactly once.
   * Helius retries non-2xx up to 3×; that is safe for the same reason.
   *
   * @param {Array|object} payload  raw Helius delivery body
   * @returns {Promise<{credited: object[], pending: object[], scanned: number}>}
   */
  async heliusWebhook(payload) {
    if (!this.pool) throw new Error('pool is not enabled (POOL_ENABLED=1)');
    const addr = this.poolAddress();
    if (!addr) throw new Error('no wallet address to value the pool against');
    const conn = new Connection(this.config.rpcUrl);
    const res = await applyHeliusDelivery(this.pool, payload, {
      poolAddress: addr,
      solPriceUsd: this.solPriceUsd(),
      getNavUsd: () => this._poolNavUsd(conn, addr),
    });
    for (const c of res.credited) {
      this.emit({ type: 'pool-deposit', code: c.code, usd: c.usd, sol: c.sol, shares: c.shares, signature: c.signature, via: 'helius' });
    }
    for (const row of res.pending) {
      this.emit({ type: 'pool-pending', signature: row.signature, sol: row.sol, memo: row.memo, via: 'helius' });
    }
    return res;
  }

  /** Operator assigns a parked (memo-less/unknown-code) deposit to a member. */
  async poolAssignDeposit(signature, code) {
    if (!this.pool) throw new Error('pool is not enabled (POOL_ENABLED=1)');
    const row = this.pool.data.pending.find((x) => x.signature === String(signature));
    if (!row) throw new Error(`no pending deposit with signature ${String(signature).slice(0, 12)}`);
    const addr = this.poolAddress();
    if (!addr) throw new Error('no wallet address to value the pool against');
    const conn = new Connection(this.config.rpcUrl);
    const lamports = await conn.getBalance(addr);
    const solPx = this.solPriceUsd();
    const rec = this.pool.assignDeposit({
      signature: row.signature, code, lamports: row.lamports, solPriceUsd: solPx,
      // wallet balance already includes this parked deposit, so NAV ≥ deposit
      // holds by construction.
      navUsd: (lamports / 1e9) * solPx,
      at: row.at,
    });
    this.emit({ type: 'pool-deposit', code: String(code).toUpperCase(), usd: rec.usd, sol: rec.sol, shares: rec.shares, signature: rec.signature, assigned: true });
    return rec;
  }

  /**
   * "Scan now" — one FULL pass over every enabled pair's configured combos.
   *
   * This is deliberately different from the loop's tick: a tick is a budget
   * slice (a couple of combos, sized to finish inside the interval), so pressing
   * "Scan now" used to look exactly like starting the loop and never produced
   * fresh numbers for the whole board. The sweep prices everything once, in
   * staleness order, capped at SWEEP_MAX_SEC, and reports progress through
   * `_sweep` (POST /api/scan is async; the dashboard polls it).
   */
  async sweepOnce({ maxSec = null } = {}) {
    if (this.scanning || this._sweep) {
      // A loop cycle is in flight. Queue the sweep so the NEXT tick runs it
      // instead of a rotation slice — refusing the button just because a 2s
      // cycle happened to be running made "Scan all pairs" look broken while
      // the loop was on (which is exactly when you press it).
      this._sweepRequested = true;
      return { ok: true, started: true, queued: true, mode: 'sweep', sweep: this._sweep ?? null };
    }
    this._sweepRequested = false;
    const saved = this.config.sweepMaxSec;
    if (Number(maxSec) > 0) this.config.sweepMaxSec = Number(maxSec);
    const jobs = this._scanJobs(this.config.pairs.filter((p) => this.enabledPairs.has(p.id)));
    try {
      await this.scanOnce({ full: true });
      return { ok: true, started: true, mode: 'sweep', combos: jobs.length, combosPriced: this._lastCombosThisCycle ?? null };
    } finally {
      this.config.sweepMaxSec = saved;
    }
  }

  /** Cancel a running (or queued) sweep; the loop keeps its normal cadence. */
  cancelSweep() {
    const queued = this._sweepRequested;
    this._sweepRequested = false;
    if (!this._sweep) return { ok: Boolean(queued), running: false, cancelledQueued: Boolean(queued) };
    this._sweep.abort = true;
    return { ok: true, running: true };
  }

  /**
   * CEX spread scan: one batched Binance bookTicker call for all scanned
   * symbols, then DEX-leg-implied price vs CEX bid/ask per pair.
   */
  async _scanCex(enabledPairs) {
    const STABLES = new Set(['USDC', 'USDT']);
    const byBase = new Map(); // symbol -> { pair, quote }
    const skips = this._cexSkips = new Map(); // pairId -> why there is no CEX row
    const skip = (p, why) => { if (!skips.has(p.id)) skips.set(p.id, why); };
    for (const p of enabledPairs) {
      // Two stables against each other have no DEX↔CEX basis AND poison the
      // batched Binance call: USDT/USDC builds the symbol `USDTUSDT`, which
      // Binance rejects with "Invalid symbol" — and because it rejects the WHOLE
      // `symbols=[...]` batch, enabling that pair used to kill every CEX row on
      // the board until it was disabled again.
      if (p.base === p.quote) { skip(p, 'base and quote are the same asset'); continue; }
      if (STABLES.has(p.base) && STABLES.has(p.quote)) { skip(p, 'stable/stable pair: no DEX↔CEX basis (and no valid Binance symbol)'); continue; }
      const symbol = `${p.base}USDT`;
      if (this.binance.isUnlisted(symbol)) {
        const mins = Math.round(BinanceClient.UNLISTED_TTL_MS / 60_000);
        skip(p, `${symbol} is not listed on Binance — re-checked within ${mins} min`);
        continue;
      }
      if (!byBase.has(symbol)) byBase.set(symbol, p);
    }
    if (!byBase.size) {
      // Nothing to quote. Publish the EMPTY result rather than returning early:
      // keeping the previous rows on screen made a frozen CEX board look like a
      // live one with no data, which hid exactly this outage.
      this.cexOpportunities = [];
      return;
    }
    const real = this.binance.configured; // keys present: balances/orders are real
    const tickers = await this.binance.bookTickers([...byBase.keys()]);
    const solPx = this._lastPrices?.[MINTS.SOL] ?? 160;
    const maxAge = this.config.binance?.maxQuoteAgeSec ?? 120;
    const out = [];
    for (const [symbol, pair] of byBase) {
      const cex = tickers[symbol];
      if (!cex || !(cex.bid > 0) || !(cex.ask > 0)) { skip(pair, `no Binance book for ${symbol}`); continue; }
      // Reuse the freshest DEX quote for this pair. The ladder quotes legA as a
      // BUY (quote -> base), so the base -> quote leg — the one the CEX basis is
      // measured against — is legB.
      const r = this._lastScanByPair?.get(pair.id);
      if (!r?.best?.legB) { skip(pair, 'no DEX quote yet — the rotation has not reached this pair'); continue; }
      const ageSec = r.at ? (Date.now() - r.at) / 1000 : Infinity;
      if (ageSec > maxAge) { skip(pair, `DEX quote is ${Math.round(ageSec)}s old (> ${maxAge}s) — not comparable to a live book`); continue; }
      const cexSizeUsd = this.sizeUsdFor(pair.id, solPx ?? this.solPriceUsd());
      const ev = this.scanner.evaluateCexSpread({
        pair, dexQuote: r.best.legB, cex, dexQuoteAgeSec: ageSec,
        quoteUsd: pair.quote === 'SOL' ? solPx : 1,
        notionalUsd: cexSizeUsd,
      });
      if (!ev) { skip(pair, 'spread could not be evaluated (price leg missing)'); continue; }
      // Implausible rows (see scanner.evaluateCexSpread): shown in the table
      // with the reason, but never "ready" and never auto-executed.
      if (ev.implausible) skip(pair, ev.implausibleReason);
      ev.symbol = symbol;
      ev.cexConfigured = real;
      ev.cexAuto = real && this.cexAutoEnabled();
      // Reporting units, same as the DEX rows: the edge as an amount of the
      // pair's quote asset at the size this pair actually trades.
      ev.sizeUsd = cexSizeUsd;
      ev.quote = quoteAsset(pair);
      ev.profAmount = edgeInQuote(ev.netBps, ev.sizeUsd, ev.quote, solPx ?? this.solPriceUsd());
      ev.profText = fmtQuote(ev.profAmount, ev.quote, { sign: Number(ev.netBps) > 0 });
      out.push(ev);
      // Telegram alert on threshold clears, rate-limited to 1 / pair+direction / 10min.
      if (ev.meetsThreshold) {
        const key = `${pair.id}:${ev.direction}`;
        const last = this._cexAlertAt.get(key) ?? 0;
        if (this.config.telegramScanNotifications && Date.now() - last > 10 * 60_000) {
          this._cexAlertAt.set(key, Date.now());
          const cexQuote = ev.quote ?? quoteAsset(pair.id);
          const cexSizeUsd = Number(ev.sizeUsd ?? this.config.tradeAmountUsd);
          const cexSizeQuote = usdToQuote(cexSizeUsd, cexQuote, this.solPriceUsd());
          const cexReserve = this._gasReserveSol(this.solPriceUsd());
          const cexBase = String(pair.id).split('/')[0];
          const cexDexBuys = ev.direction === 'buy-dex-sell-cex';
          const cexWalletNeed = cexDexBuys
            ? cexSizeQuote.toFixed(6) + ' ' + cexQuote + ' + ' + cexReserve.toFixed(4) + ' SOL gas; Binance ' + cexBase + ' inventory'
            : (Number(ev.dexPx) > 0 ? (cexSizeUsd / Number(ev.dexPx)).toFixed(6) + ' ' + cexBase : 'DEX ' + cexBase + ' inventory')
              + ' + ' + cexReserve.toFixed(4) + ' SOL gas; Binance $' + cexSizeUsd.toFixed(2) + ' ' + cexQuote;
          this.telegram.send(tgMessage.cexSignal({
            pair: pair.id, direction: ev.direction, netBps: ev.netBps,
            profitUsd: ev.profitUsd, dexPx: ev.dexPx, cexBid: ev.cexBid, cexAsk: ev.cexAsk,
            quote: cexQuote, sizeUsd: cexSizeUsd, profitText: ev.profText,
            walletNeed: cexWalletNeed,
            walletBalance: this._walletSolCache == null ? null : Number(this._walletSolCache).toFixed(4) + ' SOL',
            executing: ev.cexAuto && this.binance.configured,
            plan: this._dollarPlan({
              isCex: true, direction: ev.direction, dexPx: ev.dexPx, pair: pair.id, sizeUsd: ev.sizeUsd, profitUsd: ev.profitUsd, netBps: ev.netBps,
              buyVenue: ev.direction === 'buy-dex-sell-cex' ? 'DEX (Jupiter)' : 'Binance',
              sellVenue: ev.direction === 'buy-dex-sell-cex' ? 'Binance' : 'DEX (Jupiter)',
            }),
          }));
        }
      }
    }
    out.sort((a, b) => (Number.isFinite(b.netBps) ? b.netBps : -1e9) - (Number.isFinite(a.netBps) ? a.netBps : -1e9));
    this.cexOpportunities = out;
    // Auto-execution of CEX spreads: armed only when keys + AUTO_TRADE and
    // either CEX_AUTO_TRADE or AUTO_EXEC_ALL (see cexAutoEnabled).
    //
    // Funding check BEFORE dispatch. The preflight refuses a direction the
    // account cannot fund (free — no order, no tx), but choosing that direction
    // anyway writes a FAILED trade into the ledger, holds the trade lock and
    // hides the one direction that is actually executable. Live evidence: 7
    // attempts, every one "Binance holds 0 BONK but this direction sells …".
    // One cached signed account read tells us which direction each candidate
    // can pay for, so the bot only auto-fires trades that can complete.
    const qualifying = out.filter((o) => o.meetsThreshold && o.netBps >= (this.config.binance.minSpreadBps ?? 15));
    const funding = await this._cexFunding(qualifying);
    const { best, unfunded } = this._pickCexAuto(qualifying, funding);
    this._cexBlocked = unfunded
      ? { pair: unfunded.pair, direction: unfunded.direction, netBps: unfunded.netBps, reason: this._cexFundingReason(unfunded, funding) }
      : null;
    if (unfunded) {
      // Surface it on the board (and to Telegram once) instead of failing a
      // trade every cycle: the row is real, the inventory is the missing piece.
      skips.set(unfunded.pair, this._cexBlocked.reason);
      const key = `fund:${unfunded.pair}:${unfunded.direction}`;
      if (Date.now() - (this._cexAlertAt.get(key) ?? 0) > 30 * 60_000) {
        this._cexAlertAt.set(key, Date.now());
        this.emit({ type: 'cex-unfunded', pair: unfunded.pair, direction: unfunded.direction, reason: this._cexBlocked.reason });
      }
    }
    if (best && best.cexAuto && this.binance.configured && !this._tradeLock) {
      this.executeCexOpportunity(best, { auto: true }).catch((e) =>
        this.emit({ type: 'trade-error', error: `CEX: ${String(e.message || e).slice(0, 200)}` }));
    }
  }

  /**
   * Cross-venue CEX sweep: fetch seven exchanges' spot books and compare them
   * with each other. Binance/OKX/Bybit/Bitget/Luno/Quidax answer in ONE batched
   * request each; Coincheck has no all-pairs endpoint, so it is polled per
   * configured JPY market. Total: ~7 requests per sweep, throttled to
   * `cexArb.everySec` (default 60s) so it never competes with the scan loop.
   *
   * Read-only. Nothing here places an order: a profitable cross-venue row is a
   * SIGNAL until per-venue execution clients exist for it, and each row carries
   * `reasons` explaining exactly which condition it failed.
   */
  /**
   * Probe which keyed venues can actually SIGN a request from this host.
   * Read-only (`GET /account`), cached for `SIGNING_CHECK_SEC` (default 300s) so
   * a 60s sweep does not hammer the exchanges. Never throws: a failed probe
   * leaves the previous verdict in place rather than unlocking execution.
   */
  async _refreshSigningHealth(force = false) {
    const everySec = Number(this.config.signingCheckSec ?? 300);
    // `force` is the operator's "Re-probe": a key added a minute ago would
    // otherwise stay invisible until the cache window expires.
    if (!force && this._signingAt && Date.now() - this._signingAt < everySec * 1000) return this._signingHealth;
    this._signingAt = Date.now();
    try {
      const res = await credentialCheck();
      for (const v of res?.venues ?? []) {
        const blockedReason = v.ok === false ? regionBlockError(v.error) : null;
        this._signingHealth.set(v.id, {
          ok: v.ok === true,
          keysPresent: Boolean(v.keysPresent),
          blocked: Boolean(blockedReason),
          error: v.error ? String(v.error).slice(0, 200) : null,
          blockedReason,
          // Read-only account capabilities; display/audit fields only.
          canTrade: typeof v.canTrade === 'boolean' ? v.canTrade : null,
          accountCanWithdraw: typeof v.accountCanWithdraw === 'boolean' ? v.accountCanWithdraw : null,
          canDeposit: typeof v.canDeposit === 'boolean' ? v.canDeposit : null,
          accountType: typeof v.accountType === 'string' ? v.accountType : null,
          accountPermissions: Array.isArray(v.accountPermissions) ? v.accountPermissions.slice(0, 20) : null,
          apiKeyStatus: v.apiKeyStatus ?? null,
          apiKeyPermissions: Array.isArray(v.apiKeyPermissions) ? v.apiKeyPermissions.slice(0, 30) : null,
          spotTradingPermissionEnabled: v.spotTradingPermissionEnabled ?? null,
          withdrawalPermissionEnabled: v.withdrawalPermissionEnabled ?? null,
          transferPermissionEnabled: v.transferPermissionEnabled ?? null,
          ipWhitelistConfigured: v.ipWhitelistConfigured ?? null,
          apiKeyValidityDays: Number.isFinite(Number(v.apiKeyValidityDays)) ? Number(v.apiKeyValidityDays) : null,
          at: this._signingAt,
        });
      }
    } catch (e) {
      this.emit({ type: 'signing-health-error', error: String(e?.message || e).slice(0, 200) });
    }
    return this._signingHealth;
  }

  /** True when this venue's signed calls are refused from this host. */
  signingBlocked(venueId) {
    const h = this._signingHealth?.get(venueId);
    return h?.blocked ? h : { blocked: false };
  }

  /** Compact view of the signing verdicts for /api/state. */
  signingView() {
    const venues = [...(this._signingHealth ?? new Map())].map(([id, h]) => ({
      id, ok: h.ok, keysPresent: h.keysPresent, blocked: h.blocked,
      error: h.error, blockedReason: h.blockedReason ?? null,
      canTrade: h.canTrade ?? null, accountCanWithdraw: h.accountCanWithdraw ?? null,
      canDeposit: h.canDeposit ?? null, accountType: h.accountType ?? null,
      accountPermissions: h.accountPermissions ?? null,
      apiKeyStatus: h.apiKeyStatus ?? null, apiKeyPermissions: h.apiKeyPermissions ?? null,
      spotTradingPermissionEnabled: h.spotTradingPermissionEnabled ?? null,
      withdrawalPermissionEnabled: h.withdrawalPermissionEnabled ?? null,
      transferPermissionEnabled: h.transferPermissionEnabled ?? null,
      ipWhitelistConfigured: h.ipWhitelistConfigured ?? null,
      apiKeyValidityDays: h.apiKeyValidityDays ?? null,
    }));
    return {
      at: this._signingAt ? new Date(this._signingAt).toISOString() : null,
      blocked: venues.filter((v) => v.blocked).map((v) => v.id),
      venues,
    };
  }

  /**
   * The cross-venue bars a row must clear to be tradable, in one place.
   *
   * netBps is already net of both taker fees, so these are profit bars, not
   * gross ones. Defaults are deliberately low (6 bps / $0.001): a thin positive
   * spread on two keyed venues is still money, and the old 15 bps bar discarded
   * exactly the rows a retail-fee matrix can produce. An operator override set
   * through POST /api/cex/floors takes precedence over env/config.
   */
  cexFloors() {
    const cfg = this.config.cexArb ?? {};
    const o = this._cexFloors ?? {};
    const bps = Number.isFinite(Number(o.minNetBps)) ? Number(o.minNetBps) : Number(cfg.minNetBps ?? 6);
    const usd = Number.isFinite(Number(o.minNetUsd)) ? Number(o.minNetUsd) : Number(cfg.minNetUsd ?? 0.001);
    return {
      minNetBps: Number.isFinite(bps) ? bps : 6,
      minNetUsd: Number.isFinite(usd) ? usd : 0.001,
      source: this._cexFloors ? 'operator' : 'config',
    };
  }

  /**
   * Set the cross-venue floors at runtime. Validated, persisted in memory.json
   * (so a redeploy keeps them), and reported back so the caller can show the
   * value the next sweep will actually use.
   */
  setCexFloors(patch = {}) {
    // An empty patch is a caller mistake even when an override already exists:
    // merging first would "succeed" and silently rewrite the stored value.
    if (patch.minNetBps === undefined && patch.minNetUsd === undefined) {
      throw new Error('nothing to set — pass minNetBps and/or minNetUsd');
    }
    const next = { ...(this._cexFloors ?? {}) };
    if (patch.minNetBps !== undefined) {
      const v = Number(patch.minNetBps);
      if (!Number.isFinite(v) || v < 0 || v > 10_000) throw new Error('minNetBps must be a number between 0 and 10000');
      next.minNetBps = Math.round(v * 100) / 100;
    }
    if (patch.minNetUsd !== undefined) {
      const v = Number(patch.minNetUsd);
      if (!Number.isFinite(v) || v < 0 || v > 10_000) throw new Error('minNetUsd must be a number between 0 and 10000');
      next.minNetUsd = Math.round(v * 10000) / 10000;
    }
    this.memory.setMeta('cexFloors', next);
    this._cexFloors = next;
    const view = this.cexFloors();
    this.emit({ type: 'cex-floors', ...view });
    return view;
  }

  async _scanCexArb(enabledPairs) {
    const cfg = this.config.cexArb ?? {};
    if (!cfg.enabled) return;
    const now = Date.now();
    if (now - (this._cexArbAt ?? 0) < (cfg.everySec ?? 60) * 1000) return;
    this._cexArbAt = now;

    // Universe = every mint the bot knows, plus any configured extras. Bounded
    // on purpose: each venue's response is filtered down to these bases before
    // it is stored (Binance returns 3,727 symbols; we keep a few hundred).
    const bases = [...new Set([...Object.keys(MINTS), ...(cfg.extraBases ?? [])])];
    // Refresh signed, read-only permissions before labelling any venue order-ready.
    const credentialResult = await credentialCheck();
    const executionEligibility = Object.fromEntries((credentialResult.venues || []).map((venue) => [venue.id, venue]));
    const status = await fetchVenueTickers({
      bases,
      quotes: cfg.quotes?.length ? cfg.quotes : null,
      env: process.env,
      executionEligibility,
      coincheckPairs: cfg.coincheckPairs?.length ? cfg.coincheckPairs : undefined,
    });
    this.venueStatus = venueHealth(status);
    // Keep the RAW rows too (health strips them): the price feed reads the
    // best stable-quoted bid/ask for each pair out of this sweep, so the
    // reference DEX↔CEX basis needs no extra HTTP call of its own.
    this._venueStatuses = status;
    this._venueBooksAt = Date.now();

    const px = this.solPriceUsd();
    // Size each row at the pair's own band floor by default: the fee line only
    // means something against the size that would actually be traded.
    const sizeUsd = cfg.sizeUsd > 0 ? cfg.sizeUsd : this.sizeBand(px).minUsd;
    const res = scanCrossVenue(status, {
      sizeUsd,
      minNetBps: this.cexFloors().minNetBps,
      minNetUsd: this.cexFloors().minNetUsd,
      maxEdgeBps: cfg.maxEdgeBps ?? 300,
      transferCostUsd: cfg.transferCostUsd ?? 0,
      includeRegional: cfg.includeRegional !== false,
    });
    // A row is "wired" when both legs have a signed order client, not merely
    // API keys. Keys make it executable in principle (no "scan-only" reason);
    // wiring is what lets this bot actually place the orders. Annotate every
    // row so the dashboard/alerts can tell "keyed but no client" from "ready
    // to fire", and rederive the tradable set against the same distinction.
    // A wired client is not a placeable one. A venue may refuse signed calls
    // from this host entirely (Binance answers 451 from Render's region while
    // its public books stay readable), and firing such a row fills one leg and
    // strands the other. Disarm it here, with the reason on the row.
    await this._refreshSigningHealth();
    for (const r of res.rows) {
      r.wired = venueCanExecute(r.buyVenue) && venueCanExecute(r.sellVenue);
      if (!Array.isArray(r.reasons)) r.reasons = [];
      const blocked = [];
      for (const side of ['buy', 'sell']) {
        const venue = side === 'buy' ? r.buyVenue : r.sellVenue;
        const h = this.signingBlocked(venue);
        if (h.blocked) blocked.push({ side, venue, blockedReason: h.blockedReason ?? null, error: h.error ?? null });
      }
      if (blocked.length) {
        r.signingBlocked = blocked;
        r.tradable = false;
        for (const b of blocked) {
          r.reasons.push(`${b.side} leg on ${b.venue} cannot sign from this host (${b.blockedReason ?? b.error})`);
        }
      }
    }
    const wiredTradable = res.rows.filter((r) => r.tradable && r.wired);
    this.cexArb = {
      at: nowIso(),
      sizeUsd,
      // Signed-call health: which wireable venues can actually place orders
      // from this host (empty `blocked` means every keyed leg can sign).
      signing: this.signingView(),
      // Fresh per-exchange decision trail for the exact permission probe and
      // order books used in this sweep. Exposed to /api/state and worker status.
      venueEligibility: buildVenueExecutionTelemetry(credentialResult.venues || [], status, {
        disabledVenues: DISABLED_CEX_VENUES,
        env: process.env,
      }),
      // The floors travel with the rows so anything reporting on them (the
      // Telegram digest, the dashboard) states the bar the rows were judged
      // against instead of re-deriving it from config that may have changed
      // since the sweep ran.
      minNetBps: this.cexFloors().minNetBps,
      minNetUsd: this.cexFloors().minNetUsd,
      rows: res.rows,
      scanned: res.scanned,
      best: res.best,
      tradable: res.tradable.length,
      wiredTradable: wiredTradable.length,
      makerTradable: res.makerTradable.length,
      venuesUp: status.filter((s) => s.ok).length,
      venuesDown: status.filter((s) => !s.ok).map((s) => ({ id: s.id, error: s.error })),
    };
    // Regional books get their own table: they are NOT cross-venue arbitrage in
    // the executable sense (a JPY leg needs JPY rails), but the implied FX rate
    // they produce is the sharpest signal in the sweep — Luno's NGN books have
    // disagreed by 90+ bps on SOL vs ETH.
    this.cexArbRegional = scanRegionalCross(status, { reference: cfg.fxReference ?? {} });
    // A tradable cross-venue row is worth saying out loud on the SSE stream: it
    // is rare (retail taker fees are ~2x the widest majors spread), so silence
    // here is the normal state and an event genuinely means something. A row
    // that is also wired (both legs have an order client) is actually placeable,
    // so try to execute it instead of only announcing it.
    if (crossVenueAutoExecutionAllowed({ wiredTradableCount: wiredTradable.length, autoTradeEnabled: this.cexAutoEnabled() })) {
      this.executeCrossVenueRow(wiredTradable[0], sizeUsd, now).catch((e) =>
        this.emit({ type: 'trade-error', error: `CEX↔CEX: ${String(e?.message || e).slice(0, 200)}` }));
    } else if (res.tradable.length) {
      this._announceCexArb(res.tradable[0], sizeUsd, now);
    }
  }

  /**
   * Announce a tradable cross-venue row: an SSE event for the dashboard and a
   * Telegram push for the operator.
   *
   * One gate for both, so a route that stays tradable for an hour costs one
   * message per 10 minutes instead of one per 60s sweep. A digest can be 15
   * minutes away and this matrix is silent most of the time, so an edge that
   * clears its floor should not have to wait for the next report — by then the
   * books have moved and the message would describe a market that no longer
   * exists. Returns whether it announced anything.
   */
  _announceCexArb(t, sizeUsd, now = Date.now()) {
    const key = `${t.pair}:${t.buyVenue}->${t.sellVenue}`;
    if (this._cexArbLastSignal === key && now - (this._cexArbSignalAt ?? 0) <= 10 * 60_000) return false;
    this._cexArbLastSignal = key;
    this._cexArbSignalAt = now;
    this.emit({ type: 'cex-arb-signal', pair: t.pair, buyVenue: t.buyVenue, sellVenue: t.sellVenue, netBps: t.netBps, netUsd: t.netUsd, sizeUsd, wired: !!t.wired });
    this.telegram?.sendMarket(tgMessage.cexArbSignal({ ...t, sizeUsd }));
    return true;
  }

  /**
   * Execute a cross-venue (CEX↔CEX) row: buy the base on `buyVenue` and sell it
   * on `sellVenue`. Both legs must have wired order clients and credentials.
   *
   * The scanner prices this as inventory-split (assets already held on both
   * sides), so the honest execution is to fire both legs against pre-positioned
   * balances. Orders are placed in parallel to minimise legging; if one leg
   * fills and the other rejects the operator is left with a one-sided position,
   * so the outcome is recorded and reported in full rather than hidden.
   */
  async executeCrossVenueRow(row, sizeUsd, now = Date.now()) {
    // Defence in depth: never place orders in manual/monitor mode, even if a caller bypasses the scan dispatch gate.
    if (!this.cexAutoEnabled()) return { ok: false, skipped: 'automatic cross-venue execution is disabled' };
    const key = `${row.pair}:${row.buyVenue}->${row.sellVenue}`;
    if (this._cexArbLastSignal === key && now - (this._cexArbSignalAt ?? 0) <= 10 * 60_000) return { ok: false, skipped: 'cooldown' };

    const { base, quote } = rowAssets(row);
    if (!base || !quote) throw new Error(`cross-venue: cannot resolve assets for ${row.pair}`);

    // Last line of defence: re-check signed account permissions immediately
    // before execution. Scanner annotations and key presence are never authority.
    const permissionCheck = await credentialCheck();
    const permissionByVenue = new Map((permissionCheck.venues || []).map((venue) => [venue.id, venue]));
    const ineligible = [row.buyVenue, row.sellVenue]
      .filter((venue) => !venueCanExecute(venue, process.env, permissionByVenue.get(venue)));
    if (ineligible.length) {
      const why = ineligible.map((venue) => {
        const result = permissionByVenue.get(venue);
        return `${venue}: ${result?.error || result?.warnings?.join('; ') || 'trading permission not verified'}`;
      }).join('; ');
      this.emit({ type: 'cross-venue-refused', pair: row.pair, buyVenue: row.buyVenue, sellVenue: row.sellVenue, venues: ineligible, error: why });
      return { ok: false, skipped: `order permissions not verified (${why})` };
    }

    // Also refuse when the host cannot sign from its current region.
    const unsignable = [row.buyVenue, row.sellVenue]
      .map((venue) => ({ venue, h: this.signingBlocked(venue) }))
      .filter((x) => x.h.blocked);
    if (unsignable.length) {
      const why = unsignable.map((x) => `${x.venue}: ${x.h.blockedReason ?? x.h.error ?? 'signed calls refused from this host'}`).join('; ');
      this.emit({ type: 'cross-venue-refused', pair: row.pair, buyVenue: row.buyVenue, sellVenue: row.sellVenue, venues: unsignable.map((x) => x.venue), error: why });
      return { ok: false, skipped: `leg cannot sign from this host (${why})` };
    }

    const buyExec = executorFor(row.buyVenue);
    const sellExec = executorFor(row.sellVenue);
    if (!buyExec || !sellExec) {
      // Keyed (executable) but not placeable: announce once per cooldown so the
      // operator sees it cleared the floors, without claiming we've executed.
      this._announceCexArb({ ...row, wired: false }, sizeUsd, now);
      return { ok: false, skipped: 'no wired order client' };
    }


    if (this._tradeLock) return { ok: false, skipped: 'trade lock held' };

    // Claim the route before placing orders so a slow in-flight attempt cannot
    // let the next sweep fire a duplicate against the same books.
    this._cexArbLastSignal = key;
    this._cexArbSignalAt = now;
    this._tradeLock = true;

    const record = {
      id: `${Date.now()}`, at: nowIso(), pair: row.pair,
      buyVenue: row.buyVenue, sellVenue: row.sellVenue,
      expectedNetBps: row.netBps, expectedNetUsd: row.netUsd,
      sizeUsd, auto: true, stages: [], status: 'pending', cex: true, crossVenue: true,
    };
    this.trades.unshift(record);
    this.emit({ type: 'trade-started', trade: record });
    this.emit({ type: 'cex-arb-signal', pair: row.pair, buyVenue: row.buyVenue, sellVenue: row.sellVenue, netBps: row.netBps, netUsd: row.netUsd, sizeUsd, wired: true, executing: true });

    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const usdFmt = (v, d = 3) => (Number.isFinite(Number(v)) ? `$${Number(v).toFixed(d)}` : '$—');
    const baseQty = Number.isFinite(Number(row.buyAsk)) && Number(row.buyAsk) > 0
      ? sizeUsd / Number(row.buyAsk)
      : null;

    try {
      record.stages.push({ at: nowIso(), type: 'cross-venue-start', pair: row.pair, buyVenue: row.buyVenue, sellVenue: row.sellVenue, sizeUsd, baseQty });
      // Inventory-split execution: spend quote on the cheap venue to buy base,
      // and sell base on the rich venue, in parallel. Each leg needs its own
      // pre-positioned balance (quote on buyVenue, base on sellVenue).
      const [buyRes, sellRes] = await Promise.allSettled([
        buyExec.marketBuy({ base, quote, quoteUsd: sizeUsd }),
        baseQty != null
          ? sellExec.marketSell({ base, quote, baseQty })
          : Promise.reject(new Error('cannot derive base quantity from buyAsk')),
      ]);

      const buyOk = buyRes.status === 'fulfilled';
      const sellOk = sellRes.status === 'fulfilled';
      record.buy = buyOk ? buyRes.value : { error: String(buyRes.reason?.message || buyRes.reason).slice(0, 200) };
      record.sell = sellOk ? sellRes.value : { error: String(sellRes.reason?.message || sellRes.reason).slice(0, 200) };
      record.stages.push({ at: nowIso(), type: 'cross-venue-result', buy: record.buy, sell: record.sell });

      if (buyOk && sellOk) {
        record.status = 'filled';
        this.emit({ type: 'trade-complete', trade: record });
        this.telegram?.send(`<b>✅ CROSS-VENUE EXECUTED — ${esc(row.pair)}</b>\n`
          + `buy <b>${esc(row.buyVenue)}</b> → sell <b>${esc(row.sellVenue)}</b>\n`
          + `expected ${Number(row.netBps).toFixed(1)} bps (${usdFmt(row.netUsd, 3)}) at ${usdFmt(sizeUsd, 0)}\n`
          + `buy: <code>${esc(JSON.stringify(record.buy).slice(0, 180))}</code>\n`
          + `sell: <code>${esc(JSON.stringify(record.sell).slice(0, 180))}</code>`);
        return { ok: true, record };
      }

      // One leg failed: report plainly — the other may have filled, leaving a
      // one-sided position that needs manual reconciliation.
      record.status = 'partial';
      const detail = [!buyOk && `buy(${row.buyVenue}): ${record.buy.error}`, !sellOk && `sell(${row.sellVenue}): ${record.sell.error}`].filter(Boolean).join(' · ');
      this.emit({ type: 'trade-error', trade: record, error: detail });
      this.telegram?.send(`<b>⚠️ CROSS-VENUE PARTIAL — ${esc(row.pair)}</b>\n`
        + `buy <b>${esc(row.buyVenue)}</b> → sell <b>${esc(row.sellVenue)}</b>\n`
        + `${esc(detail)}\n`
        + `A filled leg without its counterpart is a one-sided position — reconcile balances on both venues.`);
      return { ok: false, partial: true, record, error: detail };
    } catch (e) {
      record.status = 'error';
      record.error = String(e?.message || e).slice(0, 300);
      record.stages.push({ at: nowIso(), type: 'cross-venue-error', error: record.error });
      this.emit({ type: 'trade-error', trade: record, error: record.error });
      this.telegram?.send(`<b>❌ CROSS-VENUE FAILED — ${esc(row.pair)}</b>\n${esc(record.error)}`);
      return { ok: false, record, error: record.error };
    } finally {
      this._tradeLock = false;
    }
  }

  /**
   * DEX pool discovery (DexScreener): for every tracked token, which DEXes hold a
   * pool, how deep each is, and how far their pool prices are apart.
   *
   * This is DISCOVERY, not execution — the pool prices are not route quotes, and
   * Jupiter (which the scanner already prices) will have considered these pools
   * anyway. Its value is coverage: it is the only way this bot learns about a
   * pool on a venue the curated pair list does not know, and it is where the
   * Photon/DexScreener/Raydium/Meteora/Pump.fun deep links come from.
   */
  async _refreshDexDiscovery(enabledPairs) {
    const cfg = this.config.cexArb?.discovery ?? {};
    if (!cfg.enabled) return;
    const now = Date.now();
    if (now - (this._dexDiscoveryAt ?? 0) < (cfg.everySec ?? 300) * 1000) return;
    this._dexDiscoveryAt = now;    const tokens = [];
    const seen = new Set();
    for (const symbol of [...enabledPairs.map((p) => p.base), ...(cfg.search ?? [])]) {
      const mint = MINTS[symbol];
      if (!mint || seen.has(mint)) continue;
      seen.add(mint);
      tokens.push({ mint, symbol });
    }
    if (!tokens.length) return;
    const pools = await this.discovery.poolsForMints(tokens.map((t) => t.mint));
    // `unavailable` is carried all the way into each token's row: "no pools" and
    // "DexScreener rate-limited our egress" must not look the same on the board.
    // (Measured live: the same 17-mint request answers 200 from a home IP and
    // 429 from Railway's shared egress pool.)
    const unavailable = this.discovery.lastError
      ? `${this.discovery.lastError.slice(0, 90)}${this.discovery.rateLimited ? ` (backed off ${Math.round((this.discovery.rateLimitedUntil - Date.now()) / 60_000)} min)` : ''}`
      : null;
    const view = dexDiscoveryView(tokens, pools, { minGrossBps: cfg.minGrossBps ?? 30, unavailable });
    this.dexPools = {
      at: nowIso(),
      ...view,
      requests: this.discovery.requests,
      error: this.discovery.lastError,
      rateLimitedUntil: this.discovery.rateLimited ? new Date(this.discovery.rateLimitedUntil).toISOString() : null,
    };
    // ---- Cross-pool gaps -> rotation hints ----
    // A cheap pool and a rich pool of the SAME token disagreeing is exactly
    // which-pair-to-price-first information, and the sweep already computed it
    // — folding it into the SignalBook costs nothing. HINT ONLY: pool price is
    // discovery-grade (fee/slippage can eat a 40 bps gap), so the executable
    // table never sees these rows; the real ladder still has to price the pair
    // and the snipe gate still has to clear.
    const gapHints = poolHints(view.spreads ?? [], {
      mints: MINTS,
      minGrossBps: 30,
      ttlMs: 300_000,
    });
    if (gapHints.length) {
      const { added } = this.signalBook.ingest(FEED_SOURCE.POOL, gapHints);
      if (added) this.emit({ type: 'signals', source: FEED_SOURCE.POOL, added, total: this.signalBook.rows.length });
    }
  }

  /* ---------- External signals: the hub ---------------------------------- */

  /**
   * Poll the open signal provider and fold what it says into the SignalBook.
   *
   * THE CONTRACT: a signal is a HINT. It decides only WHICH pair the rotation
   * prices first (`SignalBook.boostFor`). It never authorises a trade: every
   * trade still re-quotes the route on chain and clears the snipe gate
   * (`_snipeGate`), so a wrong, stale or hostile provider can cost a scan and
   * nothing else. That is why this whole path is allowed to fail: an outage
   * here degrades the rotation to "no boost", it never degrades a trade.
   *
   * One open provider (CoinGecko) runs on its own cadence (SIGNALS_EVERY_SEC);
   * an outage degrades the rotation to "no boost", it never degrades a trade.
   */
  /**
   * The open-API price feed: regular fresh prices for every tracked mint plus
   * a reference DEX↔CEX basis, on its own cadence and its own failure state.
   *
   * WHY IT EXISTS (the two gaps it closes):
   *  - The executable board only prices a pair when the budget-rotated ladder
   *    reaches it, so most pairs sit at "no DEX quote yet" — no price, no
   *    edge. GeckoTerminal (keyless, batched) pulls USD prices for ALL tracked
   *    mints in one request regardless of the quote budget, with Jupiter's
   *    per-cycle prices as the fallback source.
   *  - The DEX↔CEX comparison talked to Binance only; the sweep's books
   *    (now incl. MEXC + Gate.io) feed a cross-venue basis instead.
   *
   * THE CONTRACT, same as every other hint source: reference-grade by
   * construction. Rows refresh the price column and can prioritise a pair for
   * the real ladder (`feedHints` → SignalBook → rotation boost). They NEVER
   * enter the executable opportunity table — a Gecko mid price is not a route
   * quote, so no trade can be authorised from this path, only a scan.
   */
  async priceFeed() {
    const pairs = this.config.pairs.filter((p) => this.enabledPairs.has(p.id));
    const mints = pairs.map((p) => p.mint).filter(Boolean);
    if (!mints.length) return;
    const geckoMap = this.geckoClient ? this.geckoClient._cache : {};
    const geckoAt = this.geckoClient ? this.geckoClient.lastOkAt : 0;
    const resolved = resolvePrices({
      mints,
      gecko: geckoMap,
      geckoAt,
      jupiter: this._lastPrices ?? {},
      jupiterAt: this._lastPricesAt ?? 0,
    });
    this._lastPrices = resolved;
    this._lastPricesAt = Date.now();
    if (this.geckoClient) {
      try {
        await this.geckoClient.prices(mints);
      } catch (e) {
        this.emit({ type: 'pricefeed-error', error: String(e.message || e).slice(0, 160) });
      }
    }
  }

  /**
   * Poll the open signal provider and fold what it says into the SignalBook,
   * AND mirror the rows into the screener view so the dashboard's
   * "Signals & screener" card shows real CoinGecko rows instead of an empty
   * table that reads as "no key / no data".
   *
   * THE CONTRACT: a signal is a HINT. It decides only WHICH pair the rotation
   * prices first (`SignalBook.boostFor`). It never authorises a trade: every
   * trade still re-quotes the route on chain and clears the snipe gate
   * (`_snipeGate`), so a wrong, stale or hostile provider can cost a scan and
   * nothing else. That is why this whole path is allowed to fail: an outage
   * here degrades the rotation to "no boost", it never degrades a trade.
   *
   * One open provider (CoinGecko) runs on its own cadence (300s). The real
   * polling is done by `pollOpenSignals` (src/signals.js), which is injected
   * into the bot at start and writes the screener rows here.
   */
  ingestScreenerRows(rows) {
    this.screenerRows = (Array.isArray(rows) ? rows : [])
      .map((r) => ({
        // change24h is now a PERCENT (CoinGecko's price_change_percentage_24h) after the
        // signal normalization fix; profitPct is the ranking magnitude for the screener sort.
        profitPct: Number(r.change24h ?? r.price_change_percentage_24h ?? r.price_change_24h ?? r.profitPct ?? 0),
        volumeUsd: Number(r.volumeUsd ?? r.marketCap ?? 0),
        bids: [],
        at: r.ts ? new Date(r.ts).toISOString() : new Date().toISOString(),
        pair: r.pair ?? r.symbol ?? null,
        price: r.price != null ? Number(r.price) : null,
        change24h: Number(r.change24h ?? r.price_change_percentage_24h ?? r.price_change_24h ?? null),
        changeUsd: Number(r.changeUsd ?? r.price_change_24h ?? null),
        marketCap: Number(r.marketCap ?? null),
      }))
      .sort((a, b) => Math.abs(b.profitPct) - Math.abs(a.profitPct))
      .slice(0, 100);
  }

  /**
   * The open screener rows (CoinGecko), as the dashboard shows them: the
   * source signals are the top gainers/losers per pair.
   */
  screenerView() {
    // The "Signals & screener" card shows the open provider's own rows (top
    // gainers/losers per pair). When the open provider is CoinGecko (keyless,
    // by design) these come from the CoinGecko market endpoint and are mirrored
    // here from the signal book so the card shows real prices, not an empty
    // "no key" table. `bids` stays empty: that column is for a venue book
    // provider (filled by venues sweep / price feed), not for a market list.
    return (this.screenerRows ?? []).map((r) => ({
      pair: r.pair,
      kind: 'gainer-loser',
      source: 'coingecocko',
      price: r.price,
      change24h: r.change24h,        // percent (CoinGecko price_change_percentage_24h)
      changeUsd: r.changeUsd,        // USD delta (CoinGecko price_change_24h), for a richer card
      marketCap: r.marketCap,
      profitPct: Number.isFinite(r.profitPct) ? Number(r.profitPct).toFixed(2) : null,
      volumeUsd: r.volumeUsd ? '$' + Number(r.volumeUsd).toFixed(0) : null,
      bids: [],
      at: r.at,
    }));
  }

  /**
   * The open signal hints (CoinGecko), as the dashboard shows them.
   */
  signalsView() {
    return this.signalBook.view();
  }

  /**
   * Ingest an external signal row (from POST /api/signals/ingest or a provider).
   * Writes to the signal book (hint table) AND mirrors into the screener view so
   * the dashboard's "Signals & screener" card shows the row. A hint only
   * reorders the rotation; it can never authorise a trade.
   */
  ingestSignal(s) {
    if (!s || typeof s !== 'object') throw new Error('signal row must be an object');
    const id = s.id ?? s.pair ?? s.symbol ?? ' ingested';
    const rows = []
      .concat(s)
      .map((r) => ({
        ...r,
        id: r.id ?? `ingested:${id}:${Date.now()}`,
        pair: r.pair ?? r.symbol ?? null,
        symbol: r.symbol ?? r.pair ?? null,
        source: r.source ?? 'ingested',
      }));
    const { added } = this.signalBook.ingest('ingested', rows);
    if (added && typeof this.ingestScreenerRows === 'function') {
      this.ingestScreenerRows(rows);
    }
    return { ok: true, added, total: this.signalBook.rows.length };
  }

  /**
   * The CEX-side of a cross-venue opportunity: executes a buy-dex-sell-cex
   * or buy-cex-sell-dex round trip against the configured CEX, with
   * protection locks, guardrails and Telegram fan-out.
   *
   * WHY IT EXISTS (the two gaps it closes):
   *  - The existing DEX↔CEX flow (executor) only traded via Jupiter;
   *    Binance/OKX/Bybit/Bitget/Luno/Quidax/Coincheck legs were only
   *    ever quoted, never bought.
   *  - The CEX leg alone had no reconciliation record — a failed leg-2 left
   *    a one-sided position that nobody knew about.
   */
  async executeCexOpportunity(cexOpp, { auto = false } = {}) {
    // Windowed protections apply to the CEX path too (auto path only —
    // dashboard/Telegram-triggered manual trades stay available).
    const lockCex = this._pairLocks.get(cexOpp.pair);
    if (lockCex && lockCex.until > Date.now()) {
      throw new Error(`Pair ${cexOpp.pair} locked by ${lockCex.kind} until ${new Date(lockCex.until).toISOString()}.`);
    }
    if ((this._globalLockUntil ?? 0) > Date.now()) {
      throw new Error(`Global protection lock (${this._globalLockKind ?? 'protection'}) until ${new Date(this._globalLockUntil).toISOString()} — auto trading paused.`);
    }
    if (this._tradeLock) throw new Error('Another trade is already executing — one at a time.');
    this._tradeLock = true;
    const record = {
      id: `${Date.now()}`, at: nowIso(), pair: cexOpp.pair,
      buyVenue: cexOpp.direction === 'buy-dex-sell-cex' ? 'jupiter' : 'binance',
      sellVenue: cexOpp.direction === 'buy-dex-sell-cex' ? 'binance' : 'jupiter',
      expectedNetBps: cexOpp.netBps, auto, stages: [], status: 'pending', cex: true,
    };
    this.trades.unshift(record);
    this.emit({ type: 'trade-started', trade: record });
    const onEvent = (ev) => { record.stages.push({ at: nowIso(), ...ev }); this.emit({ type: 'trade-progress', id: record.id, ...ev }); };
    // CEX leg: fix the notional at the pinned $5 per trade, no matter what the
    // shared USD band or the SOL price does. `cexFloorUsd` is the operator's
    // number — the $5 the wallet cap matches — and both CEX directions (buy
    // base with USDT, sell base for USDT) hand it to Binance as the order
    // notional.
    const cexSizeUsd = this.binance.cexTradeSizeUsd > 0
      ? this.binance.cexTradeSizeUsd
      : this.sizeUsdFor(cexOpp.pair, this.solPriceUsd());
    const usdtQty = cexSizeUsd;
    try {
      if (!this.binance.configured) throw new Error('Binance API keys not configured');
      await this.initExecutor();
      const solPx = this._lastPrices?.[MINTS.SOL] ?? 160;
      const symbol = cexOpp.symbol;
      const base = cexOpp.pair.split('/')[0];
      const baseMint = MINTS[base];
      const solBefore = await this.executor.connection.getBalance(this.config.keypair.publicKey.toBase58());

      // LIVE-FUNDS PREFLIGHT: verify the Binance keys work and the right
      // side of the inventory exists BEFORE any leg executes. The two legs
      // are sequential across venues — discovering a bad key or empty
      // balance after the DEX leg has landed orphans tokens and burns fees.
      await this._cexPreflight(cexOpp, { symbol, base, usdtQty });

      if (cexOpp.direction === 'buy-dex-sell-cex') {
        // Leg 1: BUY base on DEX with the quote asset (the REVERSE of legA,
        // which is base -> quote), then Leg 2: sell that base on Binance.
        const pairObj = this.getPair(cexOpp.pair);
        if (!pairObj) throw new Error(`Unknown pair ${cexOpp.pair}`);
        const { inputMint, outputMint } = this.scanner.resolveMints(pairObj);
        const quoteMint = outputMint; // legA's output = the quote asset
        const solPx = this._lastPrices?.[MINTS.SOL] ?? 160;
        const leg1Amount = pairObj.quote === 'SOL'
          ? toRawAmount(MINTS.SOL, usdtQty / solPx) // spend usdtQty worth of SOL
          : toRawAmount(quoteMint, usdtQty);
        onEvent({ stage: 'cex-dex-quote' });
        const quote = await this.jupiter.quote({
          inputMint: quoteMint, outputMint: inputMint,
          amount: leg1Amount, slippageBps: pairObj.slippageBps ?? 50,
          onlyDirectRoutes: true,
        });
        if (!quote) throw new Error('no DEX quote for leg 1');
        const DEC = DECIMALS;
        const outHuman = Number(quote.outAmount) / 10 ** (DEC[base] ?? 6);
        onEvent({ stage: 'leg-1-dex-send' });
        // Tipped + bundled (the CEX leg cannot wait for a slow swap, and a
        // Binance market order cannot be recalled): one on-chain leg gets the
        // same Jito treatment the two-leg round trip gets — all-or-nothing
        // landing, and never a swap parked in the public mempool while the
        // spread we measured moves away.
        const leg1 = await this.executor.executeTippedLeg(quote, 1, onEvent);
        record.signatures = [leg1.signature];
        // The DEX leg spent `usdtQty` worth of quote — the half of the trade
        // that did NOT happen on Binance, and half of the realized P&L.
        record.dexLegUsd = usdtQty;
        record.quote = pairObj.quote;
        onEvent({ stage: 'leg-2-cex-sell', qty: outHuman });
        const cexFill = await this.binance.marketOrder({ symbol, side: 'SELL', quantity: outHuman });
        record.cexFill = cexFill;
        record.cexFill = cexFill;
        record.cexLegUsd = Number(cexFill.executedQuote) || 0;
        const gotBase = cexFill.executedQty;
        if (!(gotBase > 0)) throw new Error(`Binance buy filled zero: ${JSON.stringify(cexFill).slice(0, 120)}`);
        onEvent({ stage: 'leg-2-dex-send', qty: gotBase });
        const q2 = await this.jupiter.quote({
          inputMint, outputMint,
          amount: toRawAmount(inputMint, gotBase), slippageBps: pairObj.slippageBps ?? 50,
          onlyDirectRoutes: true,
        });
        if (!q2) throw new Error('no DEX quote for leg 2');
        // Same tipped bundle as the other direction: this is the on-chain half
        // of the round trip, and it is the half that must be on time — the
        // Binance leg already fixed our entry price.
        const leg2 = await this.executor.executeTippedLeg(q2, 2, onEvent);
        record.signatures = [leg2.signature];
        // What the DEX leg actually returned, in USD — the other half of the
        // realized P&L.
        const quoteHuman = Number(q2.outAmount) / 10 ** (DEC[pairObj.quote] ?? 6);
        record.dexLegUsd = pairObj.quote === 'SOL' ? quoteHuman * solPx : quoteHuman;
        record.quote = pairObj.quote;
      }
      record.direction = cexOpp.direction;

      const solAfter = await this.executor.connection.getBalance(this.config.keypair.publicKey.toBase58());
      record.status = 'confirmed';
      record.realizedSol = (Number(solAfter) - Number(solBefore)) / 1e9; // DEX side only; CEX side in USDT
      this.stats.tradesSucceeded++;
      await this._measurePnl(record, solBefore);
      // Book the REALIZED profit (both legs) into the bot's counters and into
      // the member pool — the same number for both.
      this._bookProfit(record);
      this._rememberOutcome(record, cexOpp, null, usdtQty);
      this.telegram.send(tgMessage.cexFilled({
        pair: cexOpp.pair, direction: cexOpp.direction, netBps: cexOpp.netBps,
        quote: cexOpp.quote ?? quoteAsset(cexOpp.pair),
        sizeUsd: usdtQty,
        profitText: fmtQuote(edgeInQuote(cexOpp.netBps, usdtQty, cexOpp.quote ?? quoteAsset(cexOpp.pair), this.solPriceUsd()), cexOpp.quote ?? quoteAsset(cexOpp.pair), { sign: true }),
        realizedSol: record.realizedSol ?? 0, cexFill: record.cexFill, signatures: record.signatures ?? [],
      }));
      this.emit({ type: 'trade-confirmed', trade: record });
      return record;
    } catch (e) {
      if (record.status !== 'failed') {
        record.status = 'failed';
        record.error = String(e.message || e).slice(0, 300);
        this._persist();
        this.emit({ type: 'trade-failed', trade: record });
        record.halfCompleted = !!record.signatures?.length;
        this._alertTradeFailure(record);
      }
      // Feed failures into memory so calibration + the loss breaker see them.
      // A failure with NO on-chain signature never moved the wallet (e.g. a
      // 401 from Binance before any order) — realize it at the negative of
      // the promised edge so the adaptive floor rises, but reset the loss
      // streak: nothing was actually lost, so pausing the pair would only
      // blind the bot.
      try {
        this.memory.record({
          pair: cexOpp.pair,
          buyVenue: record.buyVenue,
          sellVenue: record.sellVenue,
          netBps: record.expectedNetBps ?? 0,
          sizeUsd: usdtQty,
          realizedSol: record.signatures?.length ? (record.realizedSol ?? null) : null,
          solPrice: this._lastPrices?.[MINTS.SOL] ?? 160,
          halfCompleted: !!record.signatures?.length,
        });
        if (!record.signatures?.length) {
          const pm = this.memory.pairMeta[cexOpp.pair];
          if (pm) { pm.lossStreak = 0; this.memory.save(); }
        }
        const pair2 = this.getPair(cexOpp.pair);
        if (pair2) {
          const base2 = pair2.minProfitBps ?? this.config.minProfitBps;
          pair2._adaptiveMinBps = this.memory.adaptiveMinBps(cexOpp.pair, base2);
        }
      } catch { /* memory must never break the error path */ }
      throw e;
    } finally {
      // ALWAYS release the lock. Live evidence: a CEX trade refused by the
      // funding preflight on 2026-10-09 07:19 left `trading: true` forever,
      // which silently blocked every later auto trade — the DEX path and the
      // CEX path both gate on this flag. One failure must not stop the bot.
      this._tradeLock = false;
    }
  }

  /**
   * Free Binance balances used to pick a FUNDABLE direction before dispatch.
   * One cached (10s) signed account read for the whole candidate list — never a
   * per-asset call storm. `ok:false` means the check itself could not run (no
   * keys, permissions, network): callers then behave exactly as before and let
   * the preflight reject for free.
   */
  async _cexFunding(candidates) {
    if (!this.binance.configured || !candidates.length) return { ok: false };
    try {
      const acct = await this.binance.account();
      const freeOf = (asset) => Number((acct.balances ?? []).find((b) => b.asset === asset)?.free ?? 0);
      const bases = [...new Set(candidates.map((o) => o.pair.split('/')[0]))];
      return { ok: true, usdt: freeOf('USDT'), free: new Map(bases.map((b) => [b, freeOf(b)])) };
    } catch {
      return { ok: false };
    }
  }

  /**
   * Can the account fund this row's Binance leg? A DEX→CEX row SELLS the base
   * on Binance, so that base must already sit there (inventory split); a
   * CEX→DEX row buys with USDT. The notional is the CEX floor (the pinned $5),
   * so funding checks agree with the actual order. Same 2% tolerance as the
   * preflight, so a row this says yes to cannot then fail for funding.
   */
  _cexDirectionFunded(o, funding) {
    if (!funding?.ok) return true; // unknown funding: let the preflight decide
    const usdtQty = this.cexFloorUsd(o, this.solPriceUsd());
    if (o.direction === 'buy-cex-sell-dex') return funding.usdt >= usdtQty;
    const x = o.direction === 'buy-dex-sell-cex' ? o : null;
    if (!x) return true;
    const px = x.cexAsk > 0 ? x.cexAsk : (x.cexBid > 0 ? x.cexBid : 0);
    const needBase = px > 0 ? usdtQty / px : Infinity;
    return (funding.free.get(o.pair.split('/')[0]) ?? 0) >= needBase * 0.98;
  }

  /**
   * Best row worth auto-firing AND the best row held back by funding. Rows are
   * pre-sorted by net bps, so this is "the most profitable FUNDABLE spread"
   * rather than "the most profitable spread, fundable or not".
   */
  _pickCexAuto(qualifying, funding) {
    const best = qualifying.find((o) => this._cexDirectionFunded(o, funding)) ?? null;
    return { best, unfunded: best ? null : (qualifying[0] ?? null) };
  }

  /** Plain-language reason a qualifying row cannot be armed (UI + alerts). */
  _cexFundingReason(o, funding) {
    // Funding reasons are about the CEX leg, which runs at the pinned $5
    // floor regardless of the shared USD band or SOL price.
    const usdtQty = this.cexFloorUsd(o, this.solPriceUsd());
    const base = o.pair.split('/')[0];
    if (!funding?.ok) return 'Binance balances could not be read (keys/permissions) — auto CEX disabled for this row';
    if (o.direction === 'buy-cex-sell-dex') {
      return `needs $${usdtQty} USDT on Binance (have $${(funding.usdt ?? 0).toFixed(2)}) — fund USDT to trade this direction`;
    }
    return `needs ${base} on Binance to sell after the DEX buy (have ${funding.free?.get(base) ?? 0}) — fund ${base} on Binance, or wait for the reverse spread`;
  }

  /**
   * Live CEX↔DEX preflight: signed Binance account check + inventory checks
   * on BOTH sides BEFORE any leg moves money. Failing here is free — no
   * order, no on-chain transaction, no orphaned position.
   */
  async _cexPreflight(cexOpp, { symbol, base, usdtQty }) {
    const liveFree = async (asset) => {
      try { return await this.binance.liveFree(asset); }
      catch (e) {
        throw new Error(`Binance preflight failed (keys/permissions): ${String(e.message || e).slice(0, 180)}`);
      }
    };
    if (cexOpp.direction === 'buy-dex-sell-cex') {
      // After the DEX buy lands we SELL the base on Binance — the account
      // must already hold (roughly) that much base inventory.
      const cexPx = (cexOpp.cexBid && cexOpp.cexBid > 0) ? cexOpp.cexBid : 1;
      const needBase = usdtQty / cexPx;
      const have = await liveFree(base);
      if (!(have >= needBase * 0.98)) {
        throw new Error(`Binance holds ${have} ${base} but this direction sells ~${needBase.toFixed(6)} after the DEX buy — fund ${base} on Binance (inventory-split arb) or trade the Binance→DEX direction.`);
      }
    } else {
      const have = await liveFree('USDT');
      if (!(have >= usdtQty)) {
        throw new Error(`Binance holds ${have} USDT but this direction buys with $${usdtQty} — fund USDT on Binance to trade it.`);
      }
      // The DEX return leg sells base tokens held in the WALLET (the Binance
      // buy credits the Binance account, not the Solana wallet).
      const pairObj = this.getPair(cexOpp.pair);
      if (pairObj && pairObj.base !== 'SOL' && MINTS[pairObj.base]) {
        const accounts = await this.executor.connection.getTokenAccountsByOwner(
          this.config.keypair.publicKey.toBase58(), MINTS[pairObj.base]);
        const held = accounts.reduce((s, a) => s + Number(a.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0), 0);
        const cexPx = (cexOpp.cexAsk && cexOpp.cexAsk > 0) ? cexOpp.cexAsk : 1;
        const needBase = usdtQty / cexPx;
        if (held < needBase * 0.98) {
          throw new Error(`Wallet holds ${held} ${pairObj.base} but the DEX return leg sells ~${needBase.toFixed(6)} — the Binance buy lands on Binance, not in the wallet. Fund ${pairObj.base} in the wallet first (inventory-split arb).`);
        }
      }
    }
  }

  start() {
    if (this.running) return;
    this.running = true;
    // Open signal provider (CoinGecko) poll.
    // Start the default keyless provider even when the config is sparse — a
    // missing openProvider (e.g. the live process's settings view exposes none)
    // must not silently turn the screener off.
    const sp = ((this.config.signals?.openProvider || 'coingecocko').toString() || 'coingecocko').toLowerCase();
    if (sp === 'coingecocko' || !this.config.signals?.openProvider) {
      pollOpenSignals(this, this.config);
    } else if (sp) {
      pollOpenSignals(this, this.config);
    }
    // Inbound command poller lives as long as the bot does (not per-start).
    if (this.tgCommandsOn && this.tgCommands.configured && !this.tgCommands.running) {
      this.tgCommands.start();
      this.telegram.send(tgMessage.help(), { silent: true });
    }
    const tick = async () => {
      if (!this.running) return;
      // Declared outside the try so the fixed-period scheduler below can use it
      // even when the cycle threw.
      const cycleStart = Date.now();
      try {
        // A queued "Scan all pairs" sweep takes this tick's slot, so the loop
        // and the sweep never run at the same time.
        const full = !!this._sweepRequested;
        this._sweepRequested = false;
        await this.scanOnce({ full });
        this._lastCycleMs = Date.now() - cycleStart;
        this._healthOk('scan');
        // A landed cycle is also the recovery from a stale-loop alert.
        if (this._health.failing.has('scan-stale')) this._healthOk('scan-stale');
      }
      catch (e) {
        this._healthFail('scan', String(e.message || e));
        this.emit({ type: 'scan-error', error: String(e.message || e) });
      }
      // Fixed-period scheduling: the next tick is due `interval` after this
      // cycle STARTED, so the cadence stays "a scan every 10s" instead of
      // "10s after the last one finished" (which doubled the real period). If
      // a cycle overruns, the next tick fires immediately.
      if (this.running) {
        const interval = Number(this.config.scanIntervalMs) || 10_000;
        const delay = Math.max(0, interval - (Date.now() - cycleStart));
        this._loopTimer = setTimeout(tick, delay);
      }
    };
    tick();
    // Stale watchdog: a hung scanOnce never schedules the next tick, so a
    // separate 30s timer checks scan freshness instead.
    if (!this._healthTimer) this._healthTimer = setInterval(() => this._healthWatchdog(), 30_000);
    this.emit({ type: 'started', intervalMs: this.config.scanIntervalMs });
    this.telegram.send(tgMessage.started({
      health: 'HEALTHZ OK · process running',
      uptime: Math.round(process.uptime()) + 's',
      scanner: 'RUNNING · ' + Math.round((Number(this.config.scanIntervalMs) || 10000) / 1000) + 's cycle',
      wallet: this.config.keypair ? this.config.keypair.publicKey.toBase58() : (this.config.walletAddress ?? 'not configured'),
      dex: 'Jupiter multi-DEX',
      cex: 'Binance public spot prices',
      pairCount: this.enabledPairs.size,
      pairs: this.config.pairs.filter((p) => this.enabledPairs.has(p.id)).map((p) => p.id).join(', '),
      autoTrade: this.autoTrade,
      memoryTrades: this.memory.ledger.length,
      commandsOn: this.tgCommandsOn,
    }), { silent: true, replyMarkup: TELEGRAM_ACTION_KEYBOARD });
  }

  stop() {
    this.running = false;
    clearTimeout(this._loopTimer);
    clearInterval(this._healthTimer);
    this._healthTimer = null;
    this.emit({ type: 'stopped' });
  }

  /* ---------- Health monitoring → Telegram alerts ----------
   * Notifies on: whole-scan-cycle failures, a hung scan loop (stale
   * watchdog), and process-level errors. First failure alerts immediately,
   * repeats are rate-limited (TELEGRAM_HEALTH_COOLDOWN_MS, default 10 min),
   * and recovery alerts once when the failing kind succeeds again.
   * Note: an unhandledRejection alerts but no longer kills the process
   * (real-funds trading keeps running); an uncaughtException still exits
   * (state is undefined) after flushing the alert, so Railway restarts. */

  _armProcessHealthHandlers() {
    if (_healthArmed) return;
    _healthArmed = true;
    const detail = (err) => {
      const s = err?.stack || String(err?.message || err);
      return String(s).split('\n').slice(0, 3).join(' | ').slice(0, 220);
    };
    process.on('unhandledRejection', (err) => {
      try { this._healthFail('unhandled-rejection', detail(err)); } catch { /* never rethrow from an alert */ }
    });
    process.on('uncaughtException', (err) => {
      try { this._healthFail('uncaught-exception', detail(err)); } catch { /* ignore */ }
      console.error('[uncaughtException]', err);
      // Undefined state — give the notifier a moment to flush, then exit.
      setTimeout(() => process.exit(1), 2000);
    });
  }

  _healthFail(kind, msg) {
    const now = Date.now();
    const cooldown = Number(process.env.TELEGRAM_HEALTH_COOLDOWN_MS) || 10 * 60_000;
    const text = String(msg).slice(0, 220);
    const st = this._health.failing.get(kind);
    if (!st) {
      this._health.failing.set(kind, { count: 1, firstAt: now, lastAlertAt: now, detail: text });
      this.telegram.sendHealth(tgMessage.health({ ok: false, kind, count: 1, uptime: Math.round(process.uptime()) }));
    } else {
      st.count++;
      st.detail = text;
      if (now - st.lastAlertAt >= cooldown) {
        st.lastAlertAt = now;
        this.telegram.sendHealth(tgMessage.health({ ok: false, kind, count: st.count, uptime: Math.round(process.uptime()) }));
      }
    }
    this.emit({ type: 'health', kind, ok: false, detail: text });
  }

  /**
   * Alert a failed trade ONCE per (pair, reason) per window.
   *
   * Every attempt is still written to the ledger, but the Telegram message is
   * not repeated: the auto path re-tries on the next scan, so an unchanging
   * cause (a refused region, a rejected key, an unfunded direction) used to send
   * the identical alert every 10 seconds until it was impossible to read. Numbers
   * in the reason are masked so "holds 0 BONK" and "holds 0.02 BONK" group
   * together. A half-completed trade is NEVER throttled — that one has money at
   * risk and must always be loud.
   */
  _alertTradeFailure(record) {
    const message = () => tgMessage.failed({
      pair: record.pair,
      error: record.error,
      halfCompleted: !!record.halfCompleted,
      realizedSol: record.realizedSol ?? null,
      signatures: record.signatures ?? [],
    });
    if (record.halfCompleted) {
      this.telegram.send(message());
      return true;
    }
    const key = `${record.pair}|${String(record.error || '').replace(/\d+(?:\.\d+)?/g, '#').slice(0, 90)}`;
    const now = Date.now();
    const cooldown = Number(process.env.TELEGRAM_TRADE_FAIL_COOLDOWN_MS) || 10 * 60_000;
    const st = this._tradeFailAlertAt.get(key) ?? { lastAt: 0, suppressed: 0 };
    if (now - st.lastAt < cooldown) {
      st.suppressed++;
      this._tradeFailAlertAt.set(key, st);
      return false;
    }
    const repeats = st.suppressed;
    this._tradeFailAlertAt.set(key, { lastAt: now, suppressed: 0 });
    this.telegram.send(message()
      + (repeats ? `\n<i>+${repeats} identical failure(s) suppressed since the last alert</i>` : ''));
    return true;
  }

  _healthOk(kind) {
    this._health.lastOkAt = Date.now();
    const st = this._health.failing.get(kind);
    if (!st) return;
    this._health.failing.delete(kind);
    this.telegram.sendHealth(tgMessage.health({ ok: true, kind, downMs: Date.now() - st.firstAt, uptime: Math.round(process.uptime()) }));
  }

  _healthWatchdog() {
    if (!this.running) return;
    const staleAfter = Math.max(4 * (this.config.scanIntervalMs || 5000), 3 * 60_000);
    // Liveness = a completed cycle OR any completed combo quote in the current
    // cycle, so a merely-slow cycle is never mistaken for a hung loop.
    const progressAt = Math.max(this._health.lastOkAt || 0, this._lastProgressAt || 0, this._health.bootedAt);
    const age = Date.now() - progressAt;
    if (age > staleAfter) {
      this._healthFail('scan-stale', `no successful scan cycle in ${Math.round(age / 1000)}s — scan loop may be hung`);
    } else if (this._health.failing.has('scan-stale')) {
      // Loop is fresh again — clear the stale flag and report recovery.
      this._healthOk('scan-stale');
    }
  }

  _healthView() {
    return {
      ok: this._health.failing.size === 0,
      failing: [...this._health.failing.entries()].map(([kind, s]) => ({
        kind, count: s.count, since: new Date(s.firstAt).toISOString(), detail: s.detail,
      })),
      lastOkAt: this._health.lastOkAt ? new Date(this._health.lastOkAt).toISOString() : null,
    };
  }

  /* ---------- Telegram command handling (/buy, /sell, /status…) ----------
   * The receiver is chat-locked; these run in the bot's own context. */

  /** Best currently-ready pair for /buy: best DEX combo, else best CEX spread. */
  _bestReadyOpportunity() {
    const dex = (this.opportunities ?? []).find((o) => o.meetsThreshold && !this._tradeLock);
    if (dex) return { kind: 'dex', op: dex, label: `${dex.pair} · ${dex.buyVenue} → ${dex.sellVenue}` };
    const cex = (this.cexOpportunities ?? []).find((o) => o.meetsThreshold && !this._tradeLock);
    if (cex) return { kind: 'cex', op: cex, label: `${cex.pair} · ${cex.direction === 'buy-dex-sell-cex' ? 'DEX → Binance' : 'Binance → DEX'}` };
    return null;
  }

  /** Data for the "ready pairs + $50/$100 projections" digests. */
  _tgPairsData() {
    const flat = this.opportunities ?? [];
    const solPx = this.solPriceUsd();
    const walletSol = this._walletSolCache;
    const fmtPrice = (value, quote, base) => {
      const n = Number(value);
      return Number.isFinite(n) && n > 0 ? n.toPrecision(6) + ' ' + quote + '/' + base : '—';
    };
    const row = (o) => {
      const quote = o.quote ?? quoteAsset(o.pair);
      const base = o.base ?? String(o.pair).split('/')[0];
      const sizeUsd = Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd);
      const amount = o.profAmount ?? edgeInQuote(o.netBps, sizeUsd, quote, solPx);
      const sizeQuote = usdToQuote(sizeUsd, quote, solPx);
      const walletNeedSol = quote === 'SOL' && solPx > 0 ? sizeUsd / (solPx * Math.max(0.01, this.walletFraction())) + this._gasReserveSol(solPx) : null;
      const profitUsd = o.profitUsd != null && Number.isFinite(Number(o.profitUsd)) ? Number(o.profitUsd) : quoteToUsd(amount, quote, solPx);
      return { pair: o.pair, quote, base, sizeUsd, sizeQuote, buyPrice: fmtPrice(o.buyPriceQuote, quote, base), sellPrice: fmtPrice(o.sellPriceQuote, quote, base),
        walletNeed: walletNeedSol != null ? walletNeedSol.toFixed(4) + ' SOL incl. reserve' : sizeQuote.toFixed(6) + ' ' + quote + ' + SOL gas reserve',
        walletBalance: walletSol != null ? Number(walletSol).toFixed(4) + ' SOL' : null, profitQuote: amount, profitUsd,
        profitText: o.profText ?? fmtQuote(amount, quote, { sign: Number(o.netBps) > 0 }), floorText: o.floorText ?? null };
    };
    const ready = flat.filter((o) => o.meetsThreshold).slice(0, 8).map((o) => ({
      ...row(o),
      route: o.buyVenue + ' → ' + o.sellVenue,
      plan: this._dollarPlan({ ...o, sizeUsd: Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd) }),
      targetProfitPlan: this._dollarPlan({ ...o, sizeUsd: Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd) }),
    }));
    const bestDex = flat[0] ?? null;
    const bestCex = (this.cexOpportunities ?? [])[0] ?? null;
    const best = (bestCex && (!bestDex || (Number(bestCex.netBps) || -1e9) > bestDex.netBps))
      ? { ...row(bestCex), floorQuote: edgeInQuote(this.config.binance?.minSpreadBps ?? 15, bestCex.sizeUsd ?? this.config.tradeAmountUsd, bestCex.quote ?? quoteAsset(bestCex.pair), solPx) }
      : (bestDex ? { ...row(bestDex), floorQuote: bestDex.floorAmount ?? null } : null);
    const marketRows = [
      ...flat.slice(0, 4).map((o) => {
        const x = row(o);
        return { pair: o.pair, route: 'DEX ↔ DEX', buyVenue: o.buyVenue, sellVenue: o.sellVenue, buyPrice: x.buyPrice, sellPrice: x.sellPrice,
          size: '$' + x.sizeUsd.toFixed(2), profit: (x.profitUsd >= 0 ? '+' : '') + '$' + x.profitUsd.toFixed(4), walletNeed: x.walletNeed,
          walletBalance: x.walletBalance, ready: !!o.meetsThreshold && !o.tradeBlocked };
      }),
      ...(this.cexOpportunities ?? []).slice(0, 4).map((o) => {
        const dexBuys = o.direction === 'buy-dex-sell-cex';
        const sizeUsd = Number(o.sizeUsd ?? this.config.tradeAmountUsd);
        const netUsd = o.profitUsd != null && Number.isFinite(Number(o.profitUsd)) ? Number(o.profitUsd) : (Number(o.netBps) / 10000) * sizeUsd;
        const buy = dexBuys ? o.dexPx : o.cexAsk;
        const sell = dexBuys ? o.cexBid : o.dexPx;
        const base = String(o.pair).split('/')[0];
        const quote = o.quote ?? quoteAsset(o.pair);
        const sizeQuote = usdToQuote(sizeUsd, quote, solPx);
        const reserve = this._gasReserveSol(solPx);
        const walletNeed = dexBuys
          ? sizeQuote.toFixed(6) + ' ' + quote + ' + ' + reserve.toFixed(4) + ' SOL gas; Binance ' + base + ' inventory'
          : (solPx > 0 && Number(o.dexPx) > 0 ? (sizeUsd / Number(o.dexPx)).toFixed(6) + ' ' + base : 'DEX ' + base + ' inventory') + ' + ' + reserve.toFixed(4) + ' SOL gas; Binance $' + sizeUsd.toFixed(2) + ' ' + quote;
        return { pair: o.pair, route: 'CEX ↔ DEX', buyVenue: dexBuys ? 'DEX' : 'Binance', sellVenue: dexBuys ? 'Binance' : 'DEX',
          buyPrice: Number(buy) > 0 ? '$' + Number(buy).toPrecision(7) : '—', sellPrice: Number(sell) > 0 ? '$' + Number(sell).toPrecision(7) : '—',
          size: '$' + sizeUsd.toFixed(2), profit: (netUsd >= 0 ? '+' : '') + '$' + netUsd.toFixed(4), walletNeed,
          walletBalance: walletSol != null ? Number(walletSol).toFixed(4) + ' SOL' : null, ready: !!o.meetsThreshold && !o.tradeBlocked };
      }),
    ];
    const cexReady = (this.cexOpportunities ?? []).filter((o) => o.meetsThreshold);
    const cexNote = cexReady.length
      ? cexReady.length + ' ready · best ' + cexReady[0].pair + ' ' + (cexReady[0].profText ?? fmtQuote(edgeInQuote(cexReady[0].netBps, this.pairAmounts.get(cexReady[0].pair) ?? this.config.tradeAmountUsd, quoteAsset(cexReady[0].pair), solPx), quoteAsset(cexReady[0].pair), { sign: true }))
      : null;
    return { items: ready, best, cexNote, matrixNote: this._tgMatrixNote(), marketRows };
  }
  /**
   * One line for the cross-venue (CEX↔CEX) matrix in the Telegram digest.
   *
   * The digest used to speak only about DEX↔CEX, so the venue-to-venue table
   * was invisible unless the dashboard was open - and "nothing on this matrix"
   * is not the same statement as "nothing worth saying", because the rows are
   * ranked by net bps whatever their sign. The top plausible rows are reported
   * with their measured numbers, and when they sit under the floor the line says
   * so explicitly rather than falling silent (silence reads as a dead scanner).
   */
  _tgMatrixNote() {
    const a = this.cexArb;
    if (!a || !Array.isArray(a.rows) || !a.rows.length) return null;
    const fmt = (r) => `${r.pair} ${r.buyVenue}→${r.sellVenue} `
      + (Number(r.netBps) >= 0 ? '+' : '')
      + `${Number(r.netBps).toFixed(1)} bps`;
    const sizeUsd = Number(a.sizeUsd) || null;
    const floorBps = Number(a.minNetBps ?? this.config.cexArb?.minNetBps ?? 6);
    // `rows` arrives ranked by netBps. Regional books are excluded here for the
    // same reason the matrix flags them: a JPY/NGN/ZAR leg has no settlement
    // rails on this bot, and an implausible row is a stale or mismatched quote
    // rather than an edge, so neither is a cross-venue opportunity.
    const good = a.rows.filter((r) => !r.regional && !r.implausible);
    if (!good.length) {
      return `no plausible edge in ${a.rows.length} row${a.rows.length === 1 ? '' : 's'}`
        + ` (best ${fmt(a.rows[0])}, flagged or regional)`;
    }
    const ready = good.find((r) => r.tradable);
    if (ready) {
      return `${Number(a.tradable) || 1} tradable · best ${fmt(ready)}`
        + (Number.isFinite(Number(ready.netUsd)) && sizeUsd ? ` ($${Number(ready.netUsd).toFixed(3)} at $${sizeUsd})` : '');
    }
    // One line per pair: the second-best route for a pair is usually its other
    // sell venue at the same price, which spends the second slot saying nothing
    // the first did not.
    const seen = new Set();
    const top = good.filter((r) => !seen.has(r.pair) && seen.add(r.pair))
      .slice(0, 2).map(fmt).join(' · ');
    return `${top} — below the ${floorBps} bps floor`
      + (sizeUsd ? ` at $${sizeUsd}` : '')
      + ` · ${good.length}/${a.rows.length} rows plausible`;
  }

  async _handleTgCommand(cmd, text) {
    try {
      if (!this.tgCommandsOn) {
        this.telegram.send(tgMessage.commandsOff());
      } else if (cmd === '/start') {
        this.start();
        this.telegram.send(tgMessage.help(), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
      } else if (cmd === '/help') {
        this.telegram.send(tgMessage.help(), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
      } else if (cmd === '/buy') {
        await this._tgBuy(text);
      } else if (cmd === '/sell') {
        this._tgSell();
      } else if (cmd === '/status') {
        this._tgStatus();
      } else if (cmd === '/pairs') {
        this.telegram.send(tgMessage.pairsDigest(this._tgPairsData()));
      } // unknown commands: silently ignore (group-chat friendly)
    } catch (e) {
      this.telegram.send(tgMessage.error({ title: `/${cmd.slice(1)} failed`, detail: String(e.message || e) }));
    }
  }

  /**
   * The profit target typed into `/buy [dollars]` — default $1.
   *
   * `/buy 5` means "make this trade worth five dollars", so the number is read
   * as the TARGET, never as a size: the size follows from the route's own edge
   * (size × target ÷ edge) and is then clamped to the band and the wallet, so
   * an unreachable target is reported by the plan rather than traded blind.
   * `force` carries no digits, so `/buy force` still parses as the default.
   */
  _buyTarget(text) {
    const m = String(text ?? '').match(/(?:^|\s)(\d+(?:\.\d+)?)\s*$/);
    const t = m ? Number(m[1]) : 1;
    return Number.isFinite(t) && t > 0 ? t : 1;
  }

  /** /buy — execute the best ready pair (or /buy force to ignore the floor). */
  async _tgBuy(text) {
    // Telegram BUY is preview-only: no mainnet order can be sent from this command.
    const pick = this._bestReadyOpportunity();
    if (!pick) { this.telegram.send(tgMessage.buyNone(), { replyMarkup: TELEGRAM_ACTION_KEYBOARD }); return; }
    const op = pick.op;
    const solPx = this.solPriceUsd();
    const sizeUsd = Number(op.sizeUsd ?? this.pairAmounts.get(op.pair) ?? this.config.tradeAmountUsd);
    const quote = op.quote ?? quoteAsset(op.pair);
    const profitUsd = op.profitUsd != null && Number.isFinite(Number(op.profitUsd)) ? Number(op.profitUsd) : (Number(op.netBps) / 10000) * sizeUsd;
    const walletSol = this._walletSolCache;
    const walletNeedSol = quote === 'SOL' && solPx > 0 ? sizeUsd / (solPx * Math.max(0.01, this.walletFraction())) + this._gasReserveSol(solPx) : null;
    const dexBuys = pick.kind === 'cex' && op.direction === 'buy-dex-sell-cex';
    const priceText = (v, unit) => Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v).toPrecision(7) + (unit ? ' ' + unit : '') : '—';
    const buyPrice = pick.kind === 'cex' ? priceText(dexBuys ? op.dexPx : op.cexAsk, '$') : priceText(op.buyPriceQuote, quote);
    const sellPrice = pick.kind === 'cex' ? priceText(dexBuys ? op.cexBid : op.dexPx, '$') : priceText(op.sellPriceQuote, quote);
    const walletNeed = walletNeedSol != null ? walletNeedSol.toFixed(4) + ' SOL incl. reserve'
      : (pick.kind === 'cex' ? 'DEX token inventory + Binance quote balance' : '$' + sizeUsd.toFixed(2) + ' in ' + quote + ' plus SOL gas');
    this.telegram.send(tgMessage.buyPreview({
      pair: op.pair, route: pick.label, buyPrice, sellPrice,
      size: '$' + sizeUsd.toFixed(2) + ' (' + usdToQuote(sizeUsd, quote, solPx).toFixed(6) + ' ' + quote + ')',
      profit: (profitUsd >= 0 ? '+' : '') + '$' + profitUsd.toFixed(4) + ' estimated net',
      walletNeed, walletBalance: walletSol != null ? Number(walletSol).toFixed(4) + ' SOL' : null,
    }), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
    this.emit({ type: 'tg-command', cmd: 'buy-preview', pair: op.pair, executed: false });
  }
  /** /sell — end trading: stop the scan loop. */
  _tgSell() {
    this.stop();
    this.telegram.send(tgMessage.sellAck(), { replyMarkup: TELEGRAM_ACTION_KEYBOARD });
    this.emit({ type: 'tg-command', cmd: 'sell' });
  }

  /** /status — loop, bankroll, command state. */
  _tgStatus() {
    const solPx = this.solPriceUsd();
    const band = this.sizeBand(solPx);
    this.telegram.send(tgMessage.status({
      running: this.running,
      autoTrade: this.autoTrade,
      trading: this._tradeLock,
      // The band is always quoted in SOL — that is the unit it is configured in.
      sizeBand: { minQuote: band.minSol, maxQuote: band.maxSol, quote: 'SOL', solPrice: solPx },
      bankrollUsd: (this.config.bankrollUsd > 0 ? this.config.bankrollUsd : 0) + (this.stats.realizedSol ?? 0) * solPx,
      realizedSol: this.stats.realizedSol ?? 0,
      stats: this.stats,
      tgOn: this.telegram.enabled,
      cexAuto: this.cexAutoEnabled(),
    }));
  }

  /**
   * Execute an opportunity with inventory-safe venue rotation:
   *  1. Quote every (buy, sell) venue combo FRESH right now.
   *  2. Rank by net bps and attempt each until one executes both legs.
   *  3. If leg 1 landed but leg 2 keeps failing, complete the round trip on
   *     any working combo (or the reverse route) so we don't stack inventory.
   * AMM/simulation failures cost nothing; balance/send failures abort.
   */
  async executeOpportunity(op, { auto = false, bypassCooldown = false } = {}) {
    if (!this.config.keypair) {
      throw new Error(
        'Watch-only mode: this wallet address cannot sign transactions. ' +
        'Import its private key locally to enable trading:  node setup-wallet.mjs',
      );
    }
    // Serialize execution: overlapping trades double-spend the same balance
    // and turn a "riskless" loop into an unintended inventory position.
    if (this._tradeLock) throw new Error('Another trade is already executing — one at a time.');
    this._tradeLock = true;
    try {
      return await this._executeOpportunityInner(op, { auto, bypassCooldown });
    } finally {
      this._tradeLock = false;
    }
  }

  async _executeOpportunityInner(op, { auto = false, bypassCooldown = false } = {}) {
    // Cooldown + protection gates are pure in-memory checks: run them BEFORE
    // initializing the executor so a locked bot never even touches the RPC.
    // Per-pair cooldown after a COMPLETED trade (pre-flight failures don't
    // set it — retrying a refused trade is cheap and desirable). Manual
    // (dashboard) trades bypass the cooldown on purpose.
    if (!bypassCooldown) {
      const lastMs = this._lastTradeAt.get(op.pair) ?? 0;
      const waitMs = (this.config.cooldownSec ?? 60) * 1000 - (Date.now() - lastMs);
      if (waitMs > 0) {
        throw new Error(`Cooldown: ${op.pair} traded ${Math.round((Date.now() - lastMs) / 1000)}s ago; wait ${Math.ceil(waitMs / 1000)}s.`);
      }
    }
    // Memory circuit breaker: a pair paused by consecutive losses stays off
    // for auto trades until the pause expires (manual trades bypass).
    const paused = this.memory.pausedPairs().find((p) => p.pair === op.pair);
    if (paused && !bypassCooldown) {
      throw new Error(`Pair ${op.pair} paused by loss-streak breaker until ${paused.until}.`);
    }
    // Windowed protection locks (Freqtrade-style): pair locks and the global
    // lock block auto trades; manual bypass keeps a human override possible.
    if (!bypassCooldown) {
      const lock = this._pairLocks.get(op.pair);
      if (lock && lock.until > Date.now()) {
        throw new Error(`Pair ${op.pair} locked by ${lock.kind} until ${new Date(lock.until).toISOString()}.`);
      }
      if ((this._globalLockUntil ?? 0) > Date.now()) {
        throw new Error(`Global protection lock (${this._globalLockKind ?? 'protection'}) until ${new Date(this._globalLockUntil).toISOString()} — auto trading paused.`);
      }
    }
    await this.initExecutor();
    // Pre-quote funding guard for NON-SOL-quoted pairs: the first leg swaps
    // base -> quote, so the wallet must hold the base token. Auto trades skip
    // unfunded pairs quietly (no doomed attempt in the log / rate budget);
    // manual trades get the explicit reason.
    const pairObj = this.getPair(op.pair);
    if (pairObj && pairObj.quote !== 'SOL' && pairObj.base !== 'SOL') {
      const baseMint = MINTS[pairObj.base];
      if (baseMint) {
        const needRaw = BigInt(toRawAmount(baseMint, this.config.pairRawAmounts?.[op.pair] ?? 0.1));
        const accounts = await this.executor.connection.getTokenAccountsByOwner(
          this.config.keypair.publicKey.toBase58(), baseMint);
        const held = accounts.reduce((s2, a) => s2 + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount ?? 0), 0n);
        if (held < needRaw) {
          const msg = `Not funded: wallet holds ${held} of ${pairObj.base} but trading ${op.pair} needs ~${needRaw}.`;
          if (auto) {
            this.emit({ type: 'trade-skipped', pair: op.pair, error: msg });
            this.telegram.send(tgMessage.skipped({ pair: op.pair, error: msg }));
            return null;
          }
          throw new Error(msg);
        }
      }
    }
    this.stats.tradesAttempted++;

    const record = {
      id: `${Date.now()}`,
      at: nowIso(),
      pair: op.pair,
      buyVenue: op.buyVenue,
      sellVenue: op.sellVenue,
      expectedNetBps: op.netBps,
      expectedProfitUsd: op.profitUsd,
      auto,
      stages: [],
      status: 'pending',
    };
    this.trades.unshift(record);
    this.emit({ type: 'trade-started', trade: record });

    // Balance snapshot for realized-PnL measurement (best effort).
    let solBefore = null;
    try { solBefore = await this.executor.connection.getBalance(this.config.keypair.publicKey.toBase58()); } catch { /* ignore */ }

    const onEvent = (ev) => {
      record.stages.push({ at: nowIso(), ...ev });
      this.emit({ type: 'trade-progress', id: record.id, ...ev });
    };

    const pair = this.config.pairs.find((p) => p.id === op.pair);
    let legs = null;          // [{ signature, leg }]
    let chosen = null;        // { bk, sk, fresh, ev }
    let halfDone = false;     // leg 1 landed somewhere but leg 2 didn't yet
    let lastError = null;

    try {
      if (pair) {
        onEvent({ stage: 'requote-all-venues' });
        const quotes = [];
        // PRICE THE SIZE THAT WILL ACTUALLY BE SPENT. The scan quoted one cycle
        // ago at its own size; auto-size (the wallet rule) or a per-pair edit
        // can move it in between, and a quote for a different notional is a
        // different trade — with a different price impact and different fixed
        // costs. `execRawQuote` is that size in the quote asset, and the cost
        // model is pointed at it for the whole requote block.
        const execNotionalUsd = this.sizeUsdFor(op.pair, this.solPriceUsd());
        const execSolPx = this.solPriceUsd();
        const execRawQuote = (() => {
          const qMint = MINTS[pair.quote];
          if (!qMint || !(execNotionalUsd > 0)) return null;
          const human = pair.quote === 'SOL' ? execNotionalUsd / execSolPx : execNotionalUsd;
          try { return toRawAmount(qMint, human); } catch { return null; }
        })();
        const savedExecNotional = this.config.tradeAmountUsd;
        this.config.tradeAmountUsd = execNotionalUsd;
        this.scanner._currentPair = pair; // per-pair thresholds in evaluateSpread
        try {
          // Venue memory: try combos whose SELL venue historically returned
          // the most of what it promised first; fresh quotes still decide.
          const vScore = (v) => {
            const m = this.memory.venueMeta[v];
            return m && m.n >= 3 ? (m.wins - m.losses) / m.n : 0;
          };
          // EXECUTION LATENCY: re-quoting the full matrix is 28 combos x 2 =
          // 56 paced quotes (~1 minute at 55/min), by which time the spread the
          // trade was based on is gone — this is why auto execution kept
          // "delaying" itself out of every opportunity. Quote only a bounded
          // shortlist, ordered by what the scan already rated best (so the
          // first quote is usually the one that fires).
          const limit = Math.max(1, Math.round(
            auto ? (this.config.execRequoteCombos ?? 3) : (this.config.execRequoteCombosManual ?? 6),
          ));
          const scanned = [...(this._comboCache.get(pair.id)?.entries() ?? [])]
            .map(([key, entry]) => ({ key, netBps: entry.combo?.netBps ?? -Infinity, at: entry.at }))
            .sort((a, b) => b.netBps - a.netBps);
          const shortlist = [];
          const push = (k) => {
            const [bk, sk] = String(k).split('|');
            if (bk && sk && !shortlist.some((x) => x[0] === bk && x[1] === sk)) shortlist.push([bk, sk]);
          };
          for (const s of scanned) push(s.key);
          if (op.buyVenue && op.sellVenue) push(`${op.buyVenue}|${op.sellVenue}`);
          // Memory-ranked alternates fill any remaining slots (a combo the scan
          // has already priced leads, then the historically best sell venues).
          const matrix = [...Scanner.DEFAULT_MATRIX].sort((a, b) => vScore(b[1]) - vScore(a[1]));
          for (const [bk, sk] of matrix) { if (shortlist.length >= limit) break; push(`${bk}|${sk}`); }
          onEvent({ stage: 'requote-shortlist', combos: shortlist.length, of: matrix.length, mode: auto ? 'auto' : 'manual' });
          for (const [bk, sk] of shortlist.slice(0, limit)) {
            try {
              const fresh = await this.scanner.quoteVenues(pair, bk, sk, { rawQuoteAmount: execRawQuote });
              if (!fresh) continue;
              const ev = this.scanner.evaluateSpread(fresh);
              quotes.push({ bk, sk, fresh, ev });
            } catch { /* venue unavailable for this pair right now */ }
          }
        } finally {
          this.scanner._currentPair = null;
          this.config.tradeAmountUsd = savedExecNotional;
        }
        quotes.sort((a, b) => b.ev.netBps - a.ev.netBps);
        if (!quotes.length) throw new Error('No venue could quote this pair right now.');
        // Memory may have raised this pair's floor: don't burn attempts on
        // combos that no longer clear the adaptive bar (manual bypasses).
        const floor = pair._adaptiveMinBps ?? 0;
        onEvent({ stage: 'adaptive-floor', minProfitBps: Number(floor.toFixed(1)) });
        // Would this trade have to CREATE the token account (one-off rent)?
        // Checked once here so the gate judges the same trade that fires.
        const needsAta = auto ? await this._pairNeedsAta(pair).catch(() => null) : null;
        for (const q of quotes) {
          if (auto) {
            // Re-cost the FRESH quote with the authoritative rent state. The
            // notional was already set for the requote block, so this is the
            // same size, same fees, plus the rent only if it is really paid.
            let ev = q.ev;
            const savedN = this.config.tradeAmountUsd;
            try {
              this.config.tradeAmountUsd = execNotionalUsd;
              this.scanner._currentPair = pair;
              ev = this.scanner.evaluateSpread({ legA: q.fresh.legA, legB: q.fresh.legB }, { needsAta });
            } catch { /* keep the scan-time evaluation */ } finally {
              this.config.tradeAmountUsd = savedN;
              this.scanner._currentPair = null;
            }
            const gate = this._snipeGate({ pair, ev, scannedNet: op.netBps, floor });
            this._lastSnipeGate = {
              at: nowIso(), pair: op.pair, route: `${q.bk} → ${q.sk}`, ok: gate.ok,
              netBps: Number.isFinite(ev.netBps) ? Number(ev.netBps.toFixed(1)) : null,
              needsAta: Boolean(needsAta),
              reasons: gate.reasons,
            };
            if (!gate.ok) {
              // Report the shortfall as an amount of the pair's quote asset.
              const rawPair = this.getPair(op.pair) ?? op.pair;
              const rq = quoteAsset(rawPair);
              lastError = `snipe gate: ${gate.reasons[0]}`;
              onEvent({
                stage: 'snipe-gate-rejected', reasons: gate.reasons,
                netBps: ev.netBps, profitText: fmtQuote(edgeInQuote(ev.netBps, execNotionalUsd, rq, this.solPriceUsd()), rq, { sign: true }),
              });
              continue;
            }
            q.ev = ev; // the executed numbers must be the gated numbers
          }
          try {
            // The ladder quotes legA as the BUY (spend the quote asset on the
            // cheap venue) and legB as the SELL (return it on the rich venue),
            // which is exactly the order a SOL-funded wallet must execute in:
            // leg 1 buys the token, leg 2 sells it back.
            const leg1 = q.fresh.legA;
            const leg2 = q.fresh.legB;
            onEvent({ stage: `try-buy@${q.bk}-sell@${q.sk}` });
            legs = await this.executor.executeArb({ legA: leg1, legB: leg2, onEvent });
            chosen = q;
            break;
          } catch (e) {
            lastError = String(e.message || e);
            if (e.leg1Signature && !record.leg1Signature) record.leg1Signature = e.leg1Signature;
            // Leg 1 landed without leg 2: the sequential path marks it via
            // stages; the atomic (bundle) path via bundle-ambiguous-leg-1-landed.
            const landedLeg1 = (
              record.stages.some((s) => s.stage === 'confirmed-leg-1' && !record.stages.some((s2) => s2.stage === 'sent-leg-2')) ||
              record.stages.some((s) => s.stage === 'bundle-ambiguous-leg-1-landed')
            );
            if (landedLeg1) {
              halfDone = true;
              onEvent({ stage: 'leg2-failed-recovering', error: lastError.slice(0, 140) });
              // Keep the mid-token; try remaining combos for the return leg only.
              for (const q2 of quotes.filter((x) => x !== q)) {
                try {
                  // legA spends the quote asset and BUYS the token, so the mid
                  // token we hold is legA's OUTPUT mint; getting home means
                  // swapping that token back to legA's input (the quote asset).
                  // Size the return leg to what the wallet ACTUALLY holds
                  // on-chain (clamped to the intended trade size) — leg 1 may
                  // have filled with slippage, and a quote-sized return leg can
                  // try to sell tokens we don't have (the 02:49 BONK orphan
                  // incident).
                  const midMint = q.fresh.legA.outputMint;
                  const readHeld = async () => {
                    const accounts = await this.executor.connection.getTokenAccountsByOwner(
                      this.config.keypair.publicKey.toBase58(), midMint);
                    return accounts.reduce((s2, a) => s2 + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount ?? 0), 0n);
                  };
                  let held = await readHeld();
                  // Leg 1 just landed; a brand-new token account can lag the
                  // indexer. Give it one grace re-read before giving up.
                  if (held === 0n) { await new Promise((r2) => setTimeout(r2, 2500)); held = await readHeld(); }
                  const intended = BigInt(q.fresh.legA.outAmount);
                  const midRaw = held < intended ? held : intended;
                  if (midRaw === 0n) throw new Error('no mid-token holdings to recover');
                  const returnQuote = await this.jupiter.quote({
                    inputMint: midMint,
                    outputMint: q.fresh.legA.inputMint,
                    amount: midRaw.toString(),
                    slippageBps: this.config.slippageBps,
                    dexes: Scanner.VENUES[q2.sk],
                  });
                  if (!returnQuote) continue;
                  legs = [await this.executor.executeLeg(returnQuote, 2, onEvent)];
                  const backRaw = BigInt(returnQuote.outAmount);
                  const startRaw = BigInt(q.fresh.legA.inAmount);
                  chosen = { bk: q.bk, sk: q2.sk, ev: { netBps: Number(((backRaw - startRaw) * 10000n) / startRaw) } };
                  break;
                } catch (e2) {
                  lastError = String(e2.message || e2);
                  if (/simulation|0x/i.test(lastError)) continue;
                  throw e2;
                }
              }
              break; // either recovered or out of options
            }
            if (/simulation|0x/i.test(lastError)) continue; // AMM refused: next combo
            throw e; // balance / network errors are fatal
          }
        }
      } else {
        // No pair object (direct leg execution): use the provided legs as-is.
        legs = await this.executor.executeArb({ legA: op.legA, legB: op.legB, onEvent });
        chosen = { bk: op.buyVenue, sk: op.sellVenue, ev: { netBps: op.netBps } };
      }

      if (!legs) {
        record.status = 'failed';
        record.error = lastError || 'All venue routes failed simulation right now (markets moving) — try again shortly.';
        if (halfDone) {
          // Leg 1 landed but nothing recovered it — record the real damage.
          record.halfCompleted = true;
          await this._measurePnl(record, solBefore);
          this._bookProfit(record);
          this._rememberOutcome(record, op, null, null, { halfDone: true });
          this._lastTradeAt.set(op.pair, Date.now());
        }
        this._persist();
        this._alertTradeFailure(record);
        this.emit({ type: 'trade-failed', trade: record });
        throw new Error(record.error);
      }

      // Success bookkeeping
      record.status = 'confirmed';
      record.signatures = [
        ...(record.leg1Signature ? [record.leg1Signature] : []),
        ...legs.map((l) => l.signature),
      ];
      record.buyVenue = chosen?.bk ?? record.buyVenue;
      record.sellVenue = chosen?.sk ?? record.sellVenue;
      const netBps = chosen?.ev?.netBps ?? op.netBps;
      const notional = this.sizeUsdFor(op.pair, this.solPriceUsd());
      record.expectedNetBps = netBps;
      record.expectedProfitUsd = (netBps / 10_000) * notional;
      record.halfCompleted = halfDone;
      this.stats.tradesSucceeded++;
      this.stats.totalProfitUsd += record.expectedProfitUsd; // expected; realizedSol is the truth
      await this._measurePnl(record, solBefore);
      // The REALIZED profit (not the expected one) is what the bot reports and
      // what the member pool is credited with — the same number for both.
      this._bookProfit(record);
      this._rememberOutcome(record, op, chosen, notional);
      this._lastTradeAt.set(op.pair, Date.now());
      this._persist();
      // Telegram: report the REALIZED result (and whether recovery was used).
      try {
        const solPx = this.solPriceUsd();
        const sizeUsd = notional ?? this.pairAmounts.get(op.pair) ?? this.config.tradeAmountUsd;
        const quote = quoteAsset(this.getPair(op.pair) ?? op.pair);
        const realizedBps = record.realizedSol != null ? (record.realizedSol * solPx / sizeUsd) * 10_000 : null;
        // The realized result in the pair's own quote asset: the wallet delta is
        // measured in SOL (the DEX side), so a stable-quoted pair converts it at
        // the live price to stay comparable with its quoted edge.
        const realizedQuote = record.realizedSol == null ? null
          : (quote === 'SOL' ? record.realizedSol : record.realizedSol * solPx);
        const payload = {
          pair: op.pair, buyVenue: chosen?.bk, sellVenue: chosen?.sk, quote,
          auto,
          sizeUsd,
          sizeQuote: usdToQuote(sizeUsd, quote, solPx),
          realizedSol: record.realizedSol ?? 0, realizedBps, quotedBps: record.expectedNetBps,
          realizedQuote,
          realizedUsd: realizedQuote == null ? null : quoteToUsd(realizedQuote, quote, solPx),
          // What the trip was quoted to make, in dollars — the fill report
          // compares realized vs quoted as money, never as basis points.
          quotedUsd: (record.expectedNetBps / 10_000) * sizeUsd,
          realizedText: realizedQuote == null ? null : fmtQuote(realizedQuote, quote, { sign: true }),
          quotedText: fmtQuote(edgeInQuote(record.expectedNetBps, sizeUsd, quote, solPx), quote, { sign: true }),
          signatures: record.signatures ?? [],
          bankrollUsd: (this.config.bankrollUsd > 0 ? this.config.bankrollUsd : sizeUsd) + (this.stats.realizedSol ?? 0) * solPx,
          compoundFactor: this.config.compound
            ? this.memory.compoundFactor(
              (this.config.bankrollUsd > 0 ? this.config.bankrollUsd : sizeUsd) + (this.stats.realizedSol ?? 0) * solPx,
              this.config.bankrollUsd > 0 ? this.config.bankrollUsd : sizeUsd)
            : 1,
        };
        this.telegram.send(halfDone ? tgMessage.recovery(payload) : tgMessage.filled(payload));
      } catch { /* notify best-effort */ }
      this.emit({ type: 'trade-confirmed', trade: record });
      return record;
    } catch (err) {
      if (record.status !== 'failed') {
        record.status = 'failed';
        record.error = String(err.message || err).slice(0, 300);
        // Recovery exhausted with a fatal error while leg 1 landed: measure
        // the damage and start the cooldown so we don't pile on.
        if (halfDone) {
          record.halfCompleted = true;
          await this._measurePnl(record, solBefore);
          this._bookProfit(record);
          this._rememberOutcome(record, op, null, null, { halfDone: true });
          this._lastTradeAt.set(op.pair, Date.now());
          this.telegram.send(tgMessage.halfDone({
            pair: op.pair, realizedSol: record.realizedSol ?? null,
            realizedUsd: record.realizedSol != null ? record.realizedSol * this.solPriceUsd() : null,
            signatures: record.signatures ?? [],
          }));
        }
        this._persist();
        this.emit({ type: 'trade-failed', trade: record });
      }
      throw err;
    }
  }

  /**
   * "Why is it not trading?" — an explicit answer for the dashboard.
   *
   * A board where everything is red looks like a bug unless the bot says what
   * is missing: auto-trade off, a protection lock, no funded pair, or simply
   * that the best row is N bps short of its floor at the configured size.
   * Each of those has a different fix, so they must not be conflated.
   */
  /**
   * What the bot can actually trade, in ONE place: the wallet's balance and
   * per-trade ceiling, the band, the size each pair would be handed right now,
   * and the deposit that would raise each rung.
   *
   * Reads the CACHED balance (≤30s old, refreshed by every size calculation), so
   * the dashboard can render this on each poll for free; `wallet.balanceAgeSec`
   * says how old the number is. The dashboard does no arithmetic of its own on
   * top of this — otherwise the panel could quietly disagree with the executor.
   */
  sizingView() {
    const px = this.solPriceUsd();
    const band = this.sizeBand(px);
    // Deliberately pure: no I/O, no timers, nothing that a caller has to reason
    // about. Warming the balance is `warmWalletBalance()`'s job (the server calls
    // it), because a view that quietly fires network reads made an offline test
    // observe RPC retries as if they were its own — and a getter that can block
    // on a socket is a bug waiting for a poll loop.
    const sol = Number.isFinite(Number(this._walletSolCache)) ? Number(this._walletSolCache) : null;
    const affordable = this._walletAffordableUsd(sol, px);
    // Auto-size: the configured cap is deliberately not applied — the wallet
    // rule IS the ceiling, which is the whole point of the mode.
    const cfgCap = this.autoSize
      ? Infinity
      : (Number(this.config.maxTradeUsd) > 0 ? Number(this.config.maxTradeUsd) : Infinity);
    // The per-trade ceiling in dollars: the band cap, narrowed by the wallet.
    const capUsd = Number(Math.min(cfgCap, band.maxUsd, affordable ?? Infinity).toFixed(2));
    // Deposit asked for a size the ceiling already forbids is a promise the bot
    // cannot keep, so the target is the smaller of the request and the ceiling.
    const needFor = (sizeUsd) => (sol == null
      ? null
      : Number(Math.max(0, Math.min(Number(sizeUsd) || 0, this.walletMaxUsd()) / (this.walletFraction() * px) + this._gasReserveSol(px) - sol).toFixed(6)));
    const pairs = this.config.pairs.map((p) => {
      const quote = quoteAsset(p);
      // Exactly what `effectiveAmountUsd` would hand the executor: the operator's
      // setting compounded, clamped into the band, then to the wallet rule.
      const want = this._clampUsd(this._compoundSize(p, this.sizeUsdFor(p.id, px), px), px);
      const bound = quote === 'SOL' && affordable != null ? Math.min(want, affordable) : want;
      const effectiveUsd = Number(bound.toFixed(2));
      const shortUsd = Number((want - effectiveUsd).toFixed(2));
      // A setting above the $5 ceiling is short because of the ceiling, not the
      // balance: no deposit fixes it, so it must not be reported as one.
      const capped = quote === 'SOL' && want > this.walletMaxUsd() + 1e-9;
      return {
        id: p.id,
        quote,
        enabled: this.enabledPairs.has(p.id),
        settingUsd: want,
        effectiveUsd,
        // Which limit is doing the work: the wallet rule, the $5 ceiling, or
        // nothing (the operator's own number fits).
        limitedBy: shortUsd > 0.005 ? (capped ? 'cap' : 'wallet') : null,
        shortUsd: shortUsd > 0.005 ? shortUsd : 0,
        // The SOL deposit that would let this pair trade its full setting.
        needSol: shortUsd > 0.005 && !capped ? needFor(want) : 0,
      };
    });
    // The deposit ladder: what each rung of the band would cost to fund, so
    // "how much do I send to trade bigger?" has one answer on the screen.
    const funding = this._bandLadder(null, px).slice(0, 5).map((sizeUsd) => ({
      sizeUsd,
      // Above the ceiling no deposit reaches the rung, so it is not "reachable
      // with more SOL" — it is off the table until the limit moves.
      capped: sizeUsd > this.walletMaxUsd() + 1e-9,
      reachable: affordable != null && affordable >= sizeUsd && sizeUsd <= this.walletMaxUsd() + 1e-9,
      needSol: needFor(sizeUsd),
      needUsd: needFor(sizeUsd) == null ? null : Number((needFor(sizeUsd) * px).toFixed(2)),
    }));
    return {
      solPriceUsd: px,
      autoSize: this.autoSize,
      wallet: sol == null ? null : {
        address: this.config.keypair ? this.config.keypair.publicKey.toBase58() : (this.config.walletAddress ?? null),
        mode: this.config.keypair ? 'signer' : (this.config.walletAddress ? 'watch-only' : 'none'),
        sol: Number(sol.toFixed(9)),
        usd: Number((sol * px).toFixed(2)),
        balanceAgeSec: this._walletSolAt ? Math.round((Date.now() - this._walletSolAt) / 1000) : null,
      },
      // The rule as numbers, so the panel can show its working instead of asking
      // the operator to trust a figure.
      rule: {
        maxFraction: this.walletFraction(),
        spendPct: Math.round(this.walletFraction() * 100),
        // 'operator' when the dashboard set it, 'env' when WALLET_SPEND_PCT did,
        // 'default' when the fallback did — the card labels the knob with it.
        spendPctSource: this.walletSpendPctSource(),
        // The reserve as it is applied right now: GAS_RESERVE_USD (default $5)
        // converted at this SOL price, or the GAS_RESERVE_SOL pin when set. Both
        // are reported so the panel can show the dollar figure it was derived
        // from instead of asking the operator to trust a SOL number.
        gasReserveUsd: Number((this._gasReserveSol(px) * px).toFixed(2)),
        gasReserveSol: Number(this._gasReserveSol(px).toFixed(9)),
        // The hard per-trade ceiling the fraction rule is clipped to.
        maxUsd: this.walletMaxUsd(),
        affordableUsd: affordable == null ? null : Number(affordable.toFixed(4)),
      },
      band: { minUsd: band.minUsd, maxUsd: band.maxUsd, minSol: band.minSol, maxSol: band.maxSol },
      capUsd,
      // The OTHER leg's notional, read from the same field the Binance client is
      // given, so the panel cannot disagree with the order. It is not part of the
      // wallet ceiling: the Binance account funds that leg, and the pin is a
      // hard USD number rather than a share of a balance. Null = not pinned (the
      // CEX leg falls back to each pair's band size).
      cexSizeUsd: Number(this.binance?.cexTradeSizeUsd) > 0 ? Number(this.binance.cexTradeSizeUsd) : null,
      limitedBy: affordable == null ? null : (affordable < cfgCap && affordable < band.maxUsd ? 'wallet' : 'band'),
      belowFloor: affordable != null && affordable < band.minUsd,
      needSolForFloor: needFor(band.minUsd),
      pairs,
      funding,
    };
  }

  /**
   * May a profitable DEX↔CEX spread be executed without a click?
   *
   * One place decides this, because the answer is read by the scan loop, the
   * snipe gate, /api/state and the trade button. AUTO_EXEC_ALL exists so the
   * operator can say "trade every profitable signal in every direction" once,
   * instead of discovering that the CEX half needed a second env var.
   */
  /**
   * May a profitable DEX↔CEX spread be executed without a click?
   *
   * One place decides this, because the answer is read by the scan loop, the
   * snipe gate, /api/state and the trade button. AUTO_EXEC_ALL exists so the
   * operator can say "trade every profitable signal in every direction" once,
   * instead of discovering that the CEX half needed a second env var.
   *
   * NOTE: config.js sets `cfg.binance.autoTrade` (NOT `cexAutoTrade`); this
   * reads that actual field. AUTO_EXEC_ALL is an additional override that skips
   * the CEX_AUTO_TRADE requirement while still requiring AUTO_TRADE.
   */
  cexAutoEnabled() {
    return !!(this.autoTrade && (this.config.binance?.autoTrade || process.env.AUTO_EXEC_ALL === '1'));
  }

  _autoExecView() {
    const flat = this.opportunities ?? [];
    const dexReady = flat.filter((o) => o.meetsThreshold);
    const cexReady = (this.cexOpportunities ?? []).filter((o) => o.meetsThreshold);
    const best = flat.find((o) => !o.tradeBlocked) ?? flat[0] ?? null;
    const reasons = [];
    if (!this.running) reasons.push('scan loop is stopped');
    if (!this.autoTrade) reasons.push('AUTO_TRADE is off');
    if (!this.binance.configured) reasons.push('no Binance API keys — CEX orders cannot be signed');
    else if (!this.cexAutoEnabled()) reasons.push('CEX_AUTO_TRADE (or AUTO_EXEC_ALL) is off — DEX↔CEX signals only');
    // A spread that exists but cannot be armed is the most confusing state of
    // all ("it says +40 bps, why is nothing firing?"), so say it explicitly.
    if (this._cexBlocked) {
      const cq = this._cexBlocked.quote ?? quoteAsset(this._cexBlocked.pair);
      const cSize = this._cexBlocked.sizeUsd ?? this.pairAmounts.get(this._cexBlocked.pair) ?? this.config.tradeAmountUsd;
      const cAmt = this._cexBlocked.profText ?? fmtQuote(edgeInQuote(this._cexBlocked.netBps, cSize, cq, this.solPriceUsd()), cq, { sign: true });
      reasons.push(`CEX spread on ${this._cexBlocked.pair} (${cAmt}) is not tradable yet: ${this._cexBlocked.reason}`);
    }
    // The band (what a trade must be to pay its fixed costs) and the wallet rule
    // (what a trade can be) can contradict each other. When they do, no pair can
    // trade at ANY size and the planner has nothing to suggest, so say it here in
    // dollars and SOL: it is a funding gap, not a market condition, and it does
    // not clear on its own.
    const walletSol = this._walletSolCache;
    const px = this.solPriceUsd();
    const affordable = this._walletAffordableUsd(walletSol, px);
    const band = this.sizeBand(px);
    if (affordable != null && affordable < band.minUsd) {
      const needSol = Math.max(0, band.minUsd / (this.walletFraction() * px) + this._gasReserveSol(px) - Number(walletSol));
      // Sub-milli gaps are the common case right at the floor (a wallet can sit
      // $0.01 short of it), and rounding those up to "0.001 SOL" would overstate
      // the deposit tenfold for the operator deciding how much to send.
      const needTxt = needSol < 0.001 ? `${needSol.toFixed(6)}` : `${needSol.toFixed(3)}`;
      // …and the same trap in dollars: within a cent of the floor, two decimals
      // printed "$20.00 … under the $20.00 band floor", which reads like a bug
      // rather than an instruction. Keep the cents that carry the difference.
      const fundsTxt = band.minUsd - affordable < 0.01 ? affordable.toFixed(4) : affordable.toFixed(2);
      reasons.push(`wallet funds only $${fundsTxt} per trade at ${Number(walletSol).toFixed(3)} SOL, under the $${band.minUsd.toFixed(2)} band floor — deposit ≈${needTxt} SOL or lower TRADE_SIZE_USD`);
    }
    if (this._tradeLock) reasons.push('a trade is executing right now');
    // The wallet gate's own verdict: which pair holds the funds, or which
    // dollars are missing when none may fire.
    if (this._autoPick) {
      if (!this._autoPick.pair && this._autoPick.reason) {
        reasons.push(`auto-trade holding: ${this._autoPick.reason}`);
      } else if (this._autoPick.pair && !this._tradeLock) {
        reasons.push(`wallet-free: next auto trade is ${this._autoPick.pair} at $${Number(this._autoPick.sizeUsd ?? 0).toFixed(2)}`);
      }
    }
    if ((this._globalLockUntil ?? 0) > Date.now()) reasons.push(`global protection lock until ${new Date(this._globalLockUntil).toISOString()}`);
    if (this._sweep) reasons.push('a full sweep (Scan now) is running');
    const paused = this.memory.pausedPairs();
    if (paused.length) reasons.push(`${paused.length} pair(s) paused by the loss breaker (${paused.slice(0, 3).map((p) => p.pair).join(', ')})`);
    const blocked = this.config.pairs.filter((p) => p.unprofitableReason && this.enabledPairs.has(p.id)).length;
    if (blocked) reasons.push(`${blocked} enabled pair(s) cannot pay their fixed cost — never auto-traded (see the row's reason)`);
    // Retirees have their own line below; this one is about the STATIC
    // "cannot pay its fixed cost" flag, so the two causes never blur together.
    const lowPriority = (this._lowPriorityPairs ?? []).filter((id) => !this._isRetired(id));
    if (lowPriority.length) reasons.push(`${lowPriority.length} enabled pair(s) are low priority (${lowPriority.slice(0, 3).join(', ')}): they quote below their own fixed cost, so they are only scanned with leftover budget`);
    const retired = [...(this._retired?.values() ?? [])];
    if (retired.length) {
      const r = retired[0];
      reasons.push(`${retired.length} pair(s) auto-retired (${retired.slice(0, 3).map((x) => x.pair).join(', ')}): their best recorded gap cannot reach their own floor — e.g. ${r.pair} peaks at ${Number(r.peakGrossBps).toFixed(1)} bps vs ${Number(r.needGrossBps).toFixed(1)} bps needed; each is re-probed every ${Math.round(Number(this.config.retireReprobeSec ?? 1800) / 60)} min and "Scan now" prices them all`);
    }
    const failing = [...(this._scanFailAt ?? new Map())].filter(([, f]) => f.until > Date.now());
    if (failing.length) reasons.push(`${failing.length} pair(s) are failing quotes and backing off (${failing.slice(0, 3).map(([p]) => p).join(', ')}) — their rows show the last good quote and its age`);
    if (!reasons.length && !dexReady.length && !cexReady.length) {
      reasons.push(best
        ? (() => {
          const bq = best.quote ?? quoteAsset(best.pair);
          const bSize = best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd;
          const floorAmt = best.floorText ?? fmtQuote(edgeInQuote(best.floorBps, bSize, bq, this.solPriceUsd()), bq);
          const shortAmt = fmtQuote(edgeInQuote(best.floorBps - best.netBps, bSize, bq, this.solPriceUsd()), bq);
          return `nothing clears its floor — best is ${best.pair} at ${best.profText ?? '—'} vs floor ${floorAmt} (needs ${shortAmt} more)`;
        })()
        : 'no priced routes yet — run a scan or let a cycle finish');
    }
    return {
      autoTrade: this.autoTrade,
      dexArmed: this.autoTrade,
      cexArmed: !!(this.cexAutoEnabled() && this.binance.configured),
      readyDex: dexReady.length,
      readyCex: cexReady.length,
      // What the fire line decided on the last auto attempt: the fresh net it
      // measured and, when it refused, exactly which bar was missed.
      snipeGate: this._lastSnipeGate,
      best: best ? {
        pair: best.pair, netBps: best.netBps, floorBps: best.floorBps,
        gapBps: Number((best.floorBps - best.netBps).toFixed(1)),
        quote: best.quote ?? quoteAsset(best.pair),
        profitText: best.profText ?? '—',
        // USD-first reporting: the dashboard hint and Telegram lead with this.
        profitUsd: Number.isFinite(best.profitUsd)
          ? best.profitUsd
          : (Number.isFinite(best.netBps) && Number.isFinite(best.sizeUsd)
            ? (best.netBps / 10_000) * best.sizeUsd
            : null),
        floorText: best.floorText ?? null,
        // The floor, as an amount of the quote asset.
        floorQuote: best.floorAmount ?? edgeInQuote(best.floorBps,
          best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd,
          best.quote ?? quoteAsset(best.pair), this.solPriceUsd()),
        // How much more the best route needs, as an amount of the quote asset.
        gapText: fmtQuote(
          edgeInQuote(best.floorBps - best.netBps,
            best.sizeUsd ?? this.pairAmounts.get(best.pair) ?? this.config.tradeAmountUsd,
            best.quote ?? quoteAsset(best.pair), this.solPriceUsd()),
          best.quote ?? quoteAsset(best.pair),
        ),
        tradeBlocked: !!best.tradeBlocked,
      } : null,
      reasons,
    };
  }

  /**
   * Dashboard rows: best route per pair first (in flat order), then the
   * remaining combos, capped. Each entry keeps its index into the FULL
   * `this.opportunities` array so `/api/trade {index}` stays valid.
   */
  _headlineRows(cap = 40) {
    const out = [];
    const extra = [];
    const seen = new Set();
    this.opportunities.forEach((o, i) => {
      if (seen.has(o.pair)) extra.push({ _i: i, o });
      else { seen.add(o.pair); out.push({ _i: i, o }); }
    });
    return [...out, ...extra].slice(0, cap);
  }

  /**
   * Per-pair cross-DEX ladder: every venue stack's measured price for the SAME
   * token, with the cheapest-to-buy and richest-to-sell venue picked out.
   *
   * This is the "why" behind a DEX↔DEX row: the opportunity table says what the
   * round trip nets, and this says which two venues produced it and how far
   * every other venue was from the best price. Rows are only as fresh as the
   * pair's last ladder (`ageSec`), and `skipped` names the venues that could not
   * price the token at all that cycle.
   */
  _ladderView() {
    const now = Date.now();
    const out = {};
    for (const [pairId, l] of this._ladderByPair) {
      const pair = this.config.pairs.find((p) => p.id === pairId);
      if (!pair) continue;
      const quote = quoteAsset(pair);
      out[pairId] = {
        pair: pairId,
        at: new Date(l.at).toISOString(),
        ageSec: Math.round((now - l.at) / 1000),
        buyVenue: l.buyVenue,
        sellVenue: l.sellVenue,
        quote,
        venues: l.prices.map((p) => ({
          venue: p.venue,
          priceQuote: p.priceQuote,
          bpsVsBest: p.bpsVsBest,
          priceText: fmtQuote(p.priceQuote, quote),
        })),
        skipped: l.skipped,
      };
    }
    return out;
  }

  snapshot() {
    return {
      botName: this.config.botName,
      // Multi-user pool ledger (null unless POOL_ENABLED=1).
      pool: this.pool ? this.pool.summary() : null,
      // The reconciliation: what the BOT says it earned, what was ASSIGNED to
      // the pool, and the drift between them. `driftUsd` is 0 by construction
      // (one number feeds both books) — a non-zero drift means something wrote
      // to the books behind the ledger's back, so it is published, not hidden.
      poolReconcile: this.poolReconcile(),
      startedAt: this.startedAt,
      running: this.running,
      // There is only one execution mode: real orders on Solana + Binance
      // mainnet. Kept as an explicit field so a client never has to guess.
      execution: 'live-mainnet',
      autoTrade: this.autoTrade,
      autoSize: this.autoSize,
      scanning: this.scanning,
      cycle: this._cycle, // live cycle telemetry: { startedAt, pair, pairsDone, pairsTotal }
      // Token price history for the chart pane: one point per scan cycle, one
      // array per token. Empty until the first priced cycle.
      priceSeries: [...this._priceSeries.values()].map((s) => ({
        symbol: s.symbol,
        points: s.points.slice(-this._priceSeriesMax),
      })),
      // Every number the UI reads is in the pair's own quote asset:
      // `amountQuote` is the per-trade size in SOL (or USDT), `amountUsd` stays
      // for the API/back-compat, and `floorQuote` is the profit floor expressed
      // as an amount instead of a bps figure.
      pairs: this.config.pairs.map((p) => {
        const quote = quoteAsset(p);
        const s = pairSettings(this.config, p);
        const px = this.solPriceUsd();
        // The size is stored in USD; `amountSol`/`amountQuote` are that value in
        // the pair's own asset (SOL for X/SOL pairs, USDT otherwise) and
        // `amountUsd` is the notional the cost model, the executor and the
        // Binance leg use. All three are reported so the UI never has to convert
        // anything itself.
        const amountUsd = this.sizeUsdFor(p.id, px);
        const amountSol = Number((amountUsd / px).toFixed(6));
        // Best gross gap this pair has ever quoted (retirement evidence), shown
        // even when the pair is not retired yet: it is the number to compare
        // against the bar, and the one a retiree has to beat to come back.
        const grossPeak = peakOf(this._pairGross.get(p.id));
        const amountQuote = Number((quote === 'SOL' ? amountSol : amountUsd).toFixed(quote === 'SOL' ? 6 : 4));
        return {
          ...p,
          quote,
          enabled: this.enabledPairs.has(p.id),
          amountUsd,
          amountSol,
          amountQuote,
          // Auto-retirement, on the row the dashboard already reads: a pair held
          // out of the rotation because its best-ever gap cannot reach the gross
          // its own floor needs. `retiredReason` names both numbers, so "why is
          // this pair not moving?" is answerable without a log hunt.
          retired: this._isRetired(p.id),
          retiredReason: this._retired.get(p.id)?.reason ?? null,
          peakGrossBps: this._retired.get(p.id)?.peakGrossBps
            ?? (grossPeak ? Number(grossPeak.grossBps) : null),
          ...s,
          floorQuote: edgeInQuote(s.minProfitBps, amountUsd, quote, px),
          floorText: fmtQuote(edgeInQuote(s.minProfitBps, amountUsd, quote, px), quote),
        };
      }),
      trading: this._tradeLock,
      cycle: this._cycle,
      // Budget-rotated scan cadence: how much of the venue matrix each tick
      // prices, where the rotation currently sits, and how long a cycle takes.
      scan: {
        quotesPerCycle: this._quotesPerCycle(),
        combosPerCycle: Math.max(1, Math.floor(this._quotesPerCycle() / 2)),
        combosThisCycle: this._lastCombosThisCycle,
        cycleBudgetMs: this._cycleBudgetMs(),
        jupiterRatePerMin: this._jupiterRatePerMin(),
        jobsTotal: this._scanJobsTotal,
        cursor: this._scanCursor,
        lastCycleMs: this._lastCycleMs,
        cachedCombos: [...this._comboCache.values()].reduce((n, m) => n + m.size, 0),
        sweepMaxSec: this.config.sweepMaxSec ?? 120,
        // Enabled pairs held out of the rotation because they structurally
        // cannot pay their cost (they cost requests without ever trading).
        budgetSkipped: this._budgetSkipped ?? 0,
        budgetSkippedPairs: this._budgetSkippedPairs ?? [],
        // Auto-retired pairs: their own scans are the evidence, and each is
        // re-probed on a timer (nextProbeInSec) rather than switched off.
        retired: this._retired.size,
        retiredPairs: [...this._retired.values()].map((r) => {
          // Amounts as well as bps: the dashboard never shows bps, so the panel
          // can print "peak −0.000126 SOL vs 0.000236 SOL needed” at the cap size
          // (the size the bar is defined at) without doing its own conversion.
          const q = quoteAsset(String(r.pair));
          const px = this.solPriceUsd();
          return {
            pair: r.pair,
            quote: q,
            since: r.since,
            samples: r.samples,
            peakGrossBps: r.peakGrossBps,
            peakRoute: r.peakRoute,
            peakQuote: edgeInQuote(r.peakGrossBps, r.capUsd, q, px),
            needGrossBps: r.needGrossBps,
            needQuote: edgeInQuote(r.needGrossBps, r.capUsd, q, px),
            floorBps: r.floorBps,
            costBpsAtCap: r.costBpsAtCap,
            capUsd: r.capUsd,
            reason: r.reason,
            nextProbeInSec: Math.max(0, Math.round(
              (this._pairAttemptAt(r.pair)
                + Math.max(0, Number(this.config.retireReprobeSec ?? 1800)) * 1000
                - Date.now()) / 1000,
            )),
          };
        }),
        // Enabled pairs that can only ever be scanned with leftover budget.
        lowPriorityPairs: this._lowPriorityPairs ?? [],
        // Combos known to have no direct pool (skipped without a request).
        noRoute: this.jupiter.noRoute?.size ?? 0,
        rateLimit: {
          hits: this.jupiter.rateLimitHits ?? 0,
          pausedMs: Math.max(0, (this.jupiter.rateLimitedUntil ?? 0) - Date.now()),
          fallbacks: this.jupiter.fallbacks ?? 0,
          // Effective pacing: it falls on 429s and climbs back after clean answers.
          perMinute: this.jupiter.limiter?.perMinute ?? null,
          targetPerMinute: this._jupiterRatePerMin(),
        },
        // Pairs whose quotes are currently failing (name, retry-in, reason):
        // the reason a stale row on the board cannot be refreshed right now.
        failures: [...(this._scanFailAt ?? new Map())].map(([pairId, f]) => ({
          pair: pairId, count: f.count, retryInSec: Math.max(0, Math.round((f.until - Date.now()) / 1000)), error: f.error,
        })),
      },
      // Live full-sweep progress ("Scan now") + why the CEX board is empty.
      sweep: this._sweep ? { ...this._sweep } : null,
      lastSweep: this._lastSweep ?? null,
      cexSkips: Object.fromEntries(this._cexSkips ?? []),
      // "Why is it not trading?" — the dashboard shows this verbatim.
      autoExec: this._autoExecView(),
      // Which pair currently holds the wallet, or why none may: the single-flight
      // gate every auto trade goes through (one pair at a time, wallet-funded).
      walletGate: { busy: !!this._tradeLock, ...(this._autoPick ?? {}) },
      // Live SOL price + the trade-size band the bot honours (USD, with its SOL
      // mirror), so the UI can show sizes without converting anything itself.
      solPrice: this.solPriceUsd(),
      // What it can actually trade right now (wallet balance → per-trade
      // ceiling → each pair's effective size), for the dashboard's sizing panel.
      sizing: this.sizingView(),
      sizeBand: this.sizeBand(),
      settings: {
        // Masked: the API key in a provider URL must not ride along in every
        // dashboard poll (see maskUrlSecret).
        rpcUrl: maskUrlSecret(this.config.rpcUrl),
        scanIntervalMs: this.config.scanIntervalMs,
        tradeSizeUsd: this.config.tradeSizeUsd,
        maxTradeUsd: this.config.maxTradeUsd,
        walletMaxUsd: this.walletMaxUsd(),
        walletMaxUsdSource: this.walletMaxUsdSource(),
        tradeAmountUsd: this.tradeAmountUsd(),
        tradeAmountUsdSource: this.tradeAmountUsdSource(),
        minProfitBps: this.config.minProfitBps,
        // The editable floor is the BAR the auto-execution gate applies on top
        // of each pair's own floor; minProfitBps above stays the per-pair base.
        minProfitBpsEffective: Number(this.config.autoMinNetBps ?? 0),
        minProfitBpsSource: this._minProfitBar != null ? 'operator'
          : (Number(this.config.autoMinNetBps) > 0 ? 'env' : 'config'),
        minProfitPairsRaised: this.minProfitFloorView().pairsRaised,
        minProfitPairsEnabled: this.minProfitFloorView().pairsEnabled,
        minProfitUsd: this.config.minProfitUsd,
        minProfitUsdSource: this.minProfitUsdSource(),
        // A dollar floor divided by the notional IS a bps floor; showing it is
        // the only way to see it outranking the per-pair values.
        minProfitUsdBpsAtSize: this.minProfitUsdView().minProfitUsdBpsAtSize,
        slippageBps: this.config.slippageBps,
        maxPriorityFeeLamports: this.config.maxPriorityFeeLamports,
        executionBufferBps: this.config.executionBufferBps,
        estPriorityFeeLamports: this.config.estPriorityFeeLamports,
        cooldownSec: this.config.cooldownSec,
        jitoEnabled: this.config.jitoEnabled !== false,
        jitoTipLamports: this.config.jitoTipLamports ?? 1000,
        jitoTipSource: this.jitoTipSource(),
        // What the fee math actually charges (JITO disabled ⇒ 0), so the knob
        // cannot look live while costing nothing.
        jitoTipEffectiveLamports: this.config.jitoEnabled === false ? 0 : (this.config.jitoTipLamports ?? 1000),
        lastExecMode: this.executor?.lastMode ?? null,
        compound: !!this.config.compound,
        bankrollUsd: this.config.bankrollUsd ?? 0,
        maxLossStreak: this.config.maxLossStreak ?? 3,
        pauseMinutes: this.config.pauseMinutes ?? 30,
        wallet: this.config.keypair ? shortKey(this.config.keypair.publicKey.toBase58()) : (this.config.walletAddress ? shortKey(this.config.walletAddress) : null),
        walletAddress: this.config.keypair ? this.config.keypair.publicKey.toBase58() : this.config.walletAddress,
        walletMode: this.config.keypair ? 'signer' : (this.config.walletAddress ? 'watch-only' : 'none'),
        jupKeyless: !this.config.jupApiKey,
      },
      stats: this.stats,
      telegram: {
        enabled: this.telegram.enabled,
        configured: this.telegram.configured,
        sent: this.telegram.sent,
        failed: this.telegram.failed,
        lastError: this.telegram.lastError,
        commands: {
          on: this.tgCommandsOn,
          polling: this.tgCommands.running,
          pollCount: this.tgCommands.pollCount,
          lastCommandAt: this.tgCommands.lastCommandAt || null,
          lastError: this.tgCommands.lastError,
        },
      },
      health: this._healthView(),
      // Open signal provider (CoinGecko) and the alert fan-out.
      // `signals.latest` is the newest hints; `screener` is the provider's own
      // cross-venue table. Neither can trigger a trade on its own.
      signals: this.signalsView(),
      screener: this.screenerView().slice(0, 50),
      signalProvider: (this._signalProviderHealth?.() ?? null) ?? { configured: true, ok: false, lastOkAt: null, lastError: null },
      memory: this.memory.stats(),
      protections: this._lockState(),
      compounding: {
        enabled: !!this.config.compound,
        bankrollUsd: this.config.bankrollUsd ?? 0,
        realizedSol: this.stats.realizedSol ?? 0,
      },
      // Compact leg payloads for the two-leg flow diagram (raw amounts only).
      // `_i` is the index into the full opportunities list for /api/trade.
      // Rows for the dashboard. The board lists ONE route per pair, so the
      // payload is built headline-first: every pair's best row (in the flat
      // order, which ranks blocked/underwater pairs last) and only then the
      // extra combos. A plain `slice(0, N)` used to drop the tail entirely,
      // which hid a deliberately enabled pair (e.g. a stable loop, ranked last)
      // from the very table that explains why it is not trading.
      opportunities: this._headlineRows(40).map(({ _i, o }) => ({
        ...o,
        _i,
        // Size suggestion for this pair (null until one is planned). Attached
        // here rather than in the row cache so a fresh plan shows on the very
        // next poll instead of the next scan cycle.
        plan: this.sizePlans.get(o.pair) ?? null,
        // The same plan restated in the pair's quote asset (the UI's unit).
        planQuote: this._planInQuote(this.sizePlans.get(o.pair)),
        // The $1 ORDER plan — size + token quantity to buy on the buy venue and
        // sell on the sell venue. Same helper Telegram uses, so the column and
        // the alert can never disagree. (Named `orderPlan` because `plan` is
        // already the size suggestion.)
        orderPlan: this._dollarPlan(o),
        targetProfitPlan: this._dollarPlan({ ...o, sizeUsd: Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd) }),
        // Per-opportunity wallet funding estimate: trade inventory plus the
        // configured SOL fee reserve. This is an estimate, not an execution check.
        walletFunding: (() => {
          const quote = o.quote ?? quoteAsset(o.pair);
          const sizeUsd = Number(o.sizeUsd ?? this.pairAmounts.get(o.pair) ?? this.config.tradeAmountUsd);
          const solPx = this.solPriceUsd();
          const reserve = this._gasReserveSol(solPx);
          const quoteAmount = usdToQuote(sizeUsd, quote, solPx);
          return quote === 'SOL' && solPx > 0
            ? (sizeUsd / (solPx * Math.max(0.01, this.walletFraction())) + reserve).toFixed(4) + ' SOL incl. reserve'
            : quoteAmount.toFixed(6) + ' ' + quote + ' + ' + reserve.toFixed(4) + ' SOL gas';
        })(),
        walletBalanceSol: this._walletSolCache == null ? null : Number(this._walletSolCache),
        legA: o.legA ? { inAmount: o.legA.inAmount, outAmount: o.legA.outAmount } : null,
        legB: o.legB ? { inAmount: o.legB.inAmount, outAmount: o.legB.outAmount } : null,
      })),
      // Every pair with a size suggestion on file (dashboard ladder detail).
      sizePlans: Object.fromEntries(this.sizePlans),
      planner: {
        planEverySec: this.config.planEverySec ?? 0,
        planning: this._planning,
        lastPlanAt: this._lastPlanAt || null,
        ladder: this.config.planLadderUsd?.length ? this.config.planLadderUsd : null,
        maxTradeUsd: this.config.maxTradeUsd ?? 0,
        // Why the last auto-plan produced no suggestion (funding, inventory, no
        // priced route) — null once one succeeds. A standing reason lives here
        // instead of being re-emitted as an event every cycle.
        blocked: this._planBlocked ?? null,
        // The wallet's per-trade ceiling, from the cached balance (null until the
        // balance has been read). Compare with sizeBand.minUsd: below it, no size
        // in the band is fundable and every plan will say so.
        walletCapUsd: (() => {
          const cap = this._walletAffordableUsd(this._walletSolCache, this.solPriceUsd());
          if (cap == null) return null;
          const cfgCap = Number(this.config.maxTradeUsd) > 0 ? Number(this.config.maxTradeUsd) : Infinity;
          return Number(Math.min(cap, cfgCap).toFixed(2));
        })(),
        // Both legs' priority fee AND Jito tip, at the live SOL price — the
        // same fixed cost the snipe gate charges at the fire line.
        fixedCostUsd: Number(fixedCostUsd({
          estPriorityFeeLamports: this.config.estPriorityFeeLamports,
          solPriceUsd: this._lastPrices?.[MINTS.SOL] ?? 160,
          jitoTipLamports: this.config.jitoEnabled === false ? 0 : (this.config.jitoTipLamports ?? 0),
        }).toFixed(4)),
      },
      // ---- Cross-venue CEX arbitrage + DEX pool discovery (read-only) ----
      // `cexArb.rows` is the cross-venue spread table (gross, taker net and
      // maker net, fee line, size, per-row `reasons`), `venues` is per-venue
      // health for the seven exchanges, `cexArbRegional` is the implied-FX table
      // for the JPY/NGN/ZAR books, and `dexPools` lists every pool DexScreener
      // knows for the tracked tokens with the cross-DEX price gap between them
      // plus the Photon/DexScreener/Raydium/Meteora/Pump.fun deep links.
      cexArb: this.cexArb,
      cexArbRegional: this.cexArbRegional,
      venues: this.venueStatus,
      dexPools: this.dexPools,
      // Cross-DEX ladder per pair: each venue's price for the same token, plus
      // which venue is cheapest to buy on and which is richest to sell on.
      ladder: this._ladderView(),
      cexArbQuotes: this.config.cexArb?.quotes?.length ? this.config.cexArb.quotes : null,
      cexOpportunities: (this.cexOpportunities ?? []).slice(0, 12).map((c) => ({
        ...c,
        // Suggested size for this DEX↔CEX spread, when one has been planned.
        plan: this.sizePlans.get(`${c.pair}|cex`) ?? null,
      })),
      cex: {
        configured: this.binance.configured,
        autoTrade: !!(this.cexAutoEnabled() && this.binance.configured),
        minSpreadBps: this.config.binance?.minSpreadBps ?? 15,
      },
      trades: this.trades.slice(0, 20),
      lastError: this.scanner.lastError ?? this.jupiter.lastError,
    };
  }
}
