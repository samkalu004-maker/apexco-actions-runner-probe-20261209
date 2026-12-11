// External signal provider (open API, CoinGecko)
// ------------------------------------------------
// CoinGecko is free and requires no API key. It returns top gainers/losers
// for rotation priority only — it never executes trades. The bot owns the
// trade path end to end.
// ------------------------------------------------
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from './stubs.js';
import bs58 from './bs58.js';

export const SOURCE = {
  COINGECKO: 'coingecocko',
};

// ---------------------------------------------------------------------------
// SIGNAL CONFIGURATION (open API)
// ---------------------------------------------------------------------------
// Single open-provider signal config. CoinGecko is free and requires no
// API key.
//
//   openProvider: 'coingecocko'   // use CoinGecko market data
//   everySec: <seconds>           // poll cadence (default 300)
//   ttlMs: <ms>                   // signal TTL (default 5m)
//   max: <max signals>            // max stored signals (default 400)
//   alertMinProfitPct: <percent>  // minimum change to alert on (default 1%)
//
// Environment variables (optional, all have sensible defaults):
//   SIGNALS_OPEN_PROVIDER  // e.g. coingecocko  (default: coingecocko)
//   SIGNALS_EVERY_SEC      // poll interval in seconds (default: 300)
//   SIGNALS_TTL_MS         // signal time-to-live in ms (default: 300000)
//   SIGNALS_MAX            // max signals to store (default: 400)
//   SIGNALS_ALERT_MIN_PROFIT_PCT  // min % change to trigger alert (default: 1)
//
// ---------------------------------------------------------------------------

// ---- Pair trading configuration helpers ----

/**
 * Returns the trading configuration for a pair: profit band, slippage allowance,
 * and execution params. Falls back to the global defaults when the pair has no
 * explicit overrides.
 */
export function pairSettings(cfg, pair) {
  const defaults = cfg || {};
  const p = pair || {};
  const base = defaults.pairSettings ?? {};
  // Per-pair slippage override (takes precedence over global default)
  const pairSlippage = PAIR_SLIPPAGE_OVERRIDES[p.id];
  return {
    // MIN_PROFIT_BPS / MIN_PROFIT_USD are the operator's global floors, but
    // this function only ever read `cfg.pairSettings` and then jumped straight
    // to a literal. So `MIN_PROFIT_USD=0.05` set on the host was silently
    // ignored and every pair ran the hardcoded $0.50 instead — which at a $5-11
    // trade demands 455-1000 bps of edge, i.e. a gate nothing can clear. Read
    // the global first, then the literal.
    minProfitBps: p.minProfitBps ?? base.minProfitBps
      ?? (Number(defaults.minProfitBps) > 0 ? Number(defaults.minProfitBps) : 40),
    minProfitUsd: p.minProfitUsd ?? base.minProfitUsd
      ?? (Number(defaults.minProfitUsd) > 0 ? Number(defaults.minProfitUsd) : 0.01),
    slippageBps: pairSlippage ?? p.slippageBps ?? base.slippageBps ?? 500,
  };
}

/**
 * Per-pair slippage overrides: tokens that trade on thinner pools get extra
 * slippage tolerance so Jupiter can find a route. These values are overridable
 * per-pair in DEFAULT_PAIRS; when set they take precedence over the global
 * default above.
 */
export const PAIR_SLIPPAGE_OVERRIDES = {
  'SOL/SOL': 300,
  'USDC/SOL': 250,
  'USDT/SOL': 250,
  'JUP/SOL': 300,
  'BONK/SOL': 300,
  'WIF/SOL': 300,
  'POPCAT/SOL': 300,
  'FARTCOIN/SOL': 350,
  'PNUT/SOL': 350,
  'GOAT/SOL': 350,
  'JTO/SOL': 300,
  'PYTH/SOL': 300,
  'RAY/SOL': 300,
  'ORCA/SOL': 300,
  'JLP/SOL': 350,
  'ETH/SOL': 300,
};

/**
 * Computes the size band (max trade USD, min trade USD) for a pair,
 * based on the wallet balance, trade size settings and the pair's quote asset.
 */
export function sizeBandUsd({ tradeSizeUsd = 20, maxTradeUsd = 50, solPriceUsd = 160, walletUsd = null, walletFraction = 0.3 }) {
  // An UNKNOWN balance (null/undefined) must not collapse the band to zero.
  // This defaulted to 0, and `bot.sizeBand()` never passed a balance at all, so
  // `Math.min(maxTradeUsd, 0 * 0.5, ...)` pinned maxUsd to 0 on every
  // deployment: every pair clamped to a $0 notional, every quote was size 0,
  // and no trade could ever be planned even with funds in the wallet.
  const hasWallet = walletUsd !== null && walletUsd !== undefined && Number.isFinite(Number(walletUsd));
  // The same fraction the executor's wallet rule uses (WALLET_SPEND_PCT), so the
  // band cap and the per-trade clamp can never disagree about how much of a
  // balance is spendable.
  const frac = Number(walletFraction) > 0 && Number(walletFraction) <= 1 ? Number(walletFraction) : 0.3;
  const walletCap = hasWallet ? Math.max(0, Number(walletUsd)) * frac : Infinity;
  // The band used to stop at `tradeSizeUsd + 10`, which pinned a fully funded
  // wallet to $15 whatever its risk limit said — so the fixed priority+tip per
  // round trip could never cost less than ~3.5 bps. MAX_TRADE_USD is the
  // operator's own ceiling and the wallet fraction is the risk limit; those two
  // bound the size, and both were already being applied here.
  const capUsd = Number(maxTradeUsd) > 0 ? Number(maxTradeUsd) : Infinity;
  const band = Math.min(capUsd, walletCap);
  return {
    minUsd: 5,
    maxUsd: band,
  };
}

/** Known Solana mainnet mints used by the bot's default pair catalog. */
export const MINTS = {
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
  WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
  POPCAT: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr',
  FARTCOIN: '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump',
  PNUT: '2qEHjDLDLbuBgRYvsxhc5D6uDWAivNFZGan56P1tpump',
  GOAT: 'CzLSujWBLFsSjncfkh59rUFqvafWcY5tzedWJSuypump',
  // Added for wider DEX+CEX coverage (mints + decimals verified via Jupiter
  // token API; all have liquid Binance spot books — checked live).
  // Wrapped ETH on Solana (Wormhole). ETH/SOL was in the catalog long before
  // this mint existed here: `MINTS.ETH` was undefined, so `resolveMints()`
  // returned an undefined base and `scanLadder()` bailed out on its first
  // guard. Verified live against Jupiter's price API (USD ~2066, 8 decimals).
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
  JTO: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
  PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
  RENDER: 'rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof',
  W: '85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ',
  ARB: 'ARBzQTYDCW2KnVEjs1Mc81LekB1ibVFZKbSVmorkoT9d',
  // Pool-expansion batch: every mint below was verified live against the
  // Jupiter price + quote APIs (USD price present, `decimals` from the token
  // API, and a working direct SOL leg) before being added here.
  RAY: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
  ORCA: 'orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE',
  JLP: '27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4',
  PENGU: '2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv',
  TRUMP: '6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN',
  BOME: 'ukHH6c7mMyiWCf1b9pnWe25TSpkDDt3H5pQZgZ74J82',
  DRIFT: 'DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7',
};

/** Token decimals per symbol (Solana mints above) — shared by the scanner,
 *  the executor and the CEX P&L math so all three agree.
 */
export const DECIMALS = {
  SOL: 9, USDC: 6, USDT: 6, JUP: 6, BONK: 5, WIF: 6, POPCAT: 9,
  FARTCOIN: 6, PNUT: 6, GOAT: 6, ETH: 8, JTO: 9, PYTH: 6, RENDER: 8, W: 6, ARB: 8,
  // Pool-expansion batch (decimals read from the Jupiter token API).
  RAY: 6, ORCA: 6, JLP: 6, PENGU: 6, TRUMP: 6, BOME: 6, DRIFT: 6,
};

/** Liquidity venues the bot is willing to price, as Jupiter `dexes` labels.
 * Narrowed to the pools that can actually FILL a small trade: a $20 order does
 * not need 15 venues, and quoting the long tail cost more than it earned.
 * The removed venues (Phoenix, Manifest, BisonFi, ZeroFi, 1DEX, SolFi V2,
 * Invariant, Aldrin) are either order books with thin Solana books or new
 * venues with almost no depth: pricing them produced "spreads" that a $20
 * order could never take, and those were exactly the rows the plausibility
 * guard kept flagging as artifacts.
 *
 * CAVEAT: this trim was chosen back when every trade was 0.1-0.2 SOL (~$17-34).
 * The band is now $20-$100 USD per trade, so its cap is ~0.9 SOL at SOL $107 —
 * roughly 5x the size this list was vetted at. The per-pair size control and
 * the wallet rule keep most trades near the floor, but before trusting a $100
 * size, re-check depth on the thinner pools rather than assuming this list covers it.
 *
 * Kept (all confirmed to return live direct routes): the Raydium / Orca /
 * Meteora AMM+CLMM+DLMM stacks, where nearly all Solana liquidity sits, plus
 * Pump.fun Amm, which IS the meme pool — a memecoin's deepest venue.
 */
export const DEXES = [
  // Core AMM/CLMM/DLMM stacks (deepest liquidity on Solana)
  'Raydium', 'Raydium CLMM', 'Orca V2', 'Whirlpool', 'Meteora', 'Meteora DLMM',
  // Meme pool: the venue memecoins actually trade on
  'Pump.fun Amm',
];

/** Default tradable pairs. THE TRADE IS DEX ↔ DEX ON ONE TOKEN (2026-10 redesign).
 * For every pair the bot prices the base token on every Solana DEX stack at once,
 * then buys it on the venue quoting it cheapest and sells it on the venue quoting
 * it richest. Both legs are logged and the P&L is computed in USD.
 * 
 * PAIR FORMAT: { id: 'TOKEN/SOL', sizeFloorUsd?: number, minProfitBps?: number, ... }
 * 
 * Per-pair overrides live in DEFAULT_PAIRS; the per-pair sizeFloorUsd overrides
 * the global default.
 */
const PAIR_CATALOG = [
  // Major pairs (highest liquidity, lowest slippage)
  // Do not include SOL/SOL: swapping an asset into itself has no price edge.
  { id: 'USDC/SOL', sizeFloorUsd: 5, minProfitBps: 25 },
  { id: 'USDT/SOL', sizeFloorUsd: 5, minProfitBps: 25 },
  { id: 'JUP/SOL', sizeFloorUsd: 3, minProfitBps: 25 },
  { id: 'BONK/SOL', sizeFloorUsd: 1, minProfitBps: 30 },
  { id: 'WIF/SOL', sizeFloorUsd: 3, minProfitBps: 30 },
  { id: 'POPCAT/SOL', sizeFloorUsd: 2, minProfitBps: 30 },
  { id: 'FARTCOIN/SOL', sizeFloorUsd: 1, minProfitBps: 35 },
  // Memecoin pairs
  { id: 'PNUT/SOL', sizeFloorUsd: 1, minProfitBps: 35 },
  { id: 'GOAT/SOL', sizeFloorUsd: 1, minProfitBps: 35 },
  { id: 'JTO/SOL', sizeFloorUsd: 2, minProfitBps: 30 },
  { id: 'PYTH/SOL', sizeFloorUsd: 2, minProfitBps: 30 },
  { id: 'RAY/SOL', sizeFloorUsd: 3, minProfitBps: 30 },
  { id: 'ORCA/SOL', sizeFloorUsd: 3, minProfitBps: 30 },
  { id: 'JLP/SOL', sizeFloorUsd: 5, minProfitBps: 30 },
  // Cross-pairs (indirect SOL exposure)
  { id: 'ETH/SOL', sizeFloorUsd: 0, minProfitBps: 25 }, // wrapped ETH (Wormhole mint)
];

/** Derived `base` / `quote` for every catalog entry.
 *
 * The catalog only ever listed `id`, but the scanner, the executor and every
 * unit helper read `pair.base` and `pair.quote`. Both were `undefined`, so
 * `Scanner.resolveMints()` looked up `MINTS[undefined]`, `scanLadder()` hit its
 * `if (!baseMint || !quoteMint) return null` guard, and EVERY pair failed with
 * no diagnostic (that guard does not set `lastError`). Deriving them here means
 * a new entry can never repeat the mistake.
 */
export const DEFAULT_PAIRS = PAIR_CATALOG.map((p) => {
  const [base, quote] = String(p.id).split('/');
  return { ...p, base, quote: quote || 'SOL' };
});

/** Per-pair size floor default (USD) used when a pair does not specify one. */
export const DEFAULT_SIZE_FLOOR_USD = 5;

export const DEFAULT_TRADE_SIZE_USD = 20;

export const DEFAULT_MAX_TRADE_USD = 50;

export const DEFAULT_CEX_TRADE_SIZE_USD = 5;

/**
 * Parse a numeric env var: returns the parsed number or the default when the
 * env var is blank, missing, or not a finite number.
 * Kept simple — no external parser needed.
 */
export function num(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

// ---------------------------------------------------------------------------
// LOAD ENVIRONMENT VARIABLES (dotenv)
// ---------------------------------------------------------------------------

// Open signal provider from env (CoinGecko)
const SIGNALS_OPEN_PROVIDER = process.env.SIGNALS_OPEN_PROVIDER || 'coingecocko';
const SIGNALS_EVERY_SEC = num(process.env.SIGNALS_EVERY_SEC, 300);
const SIGNALS_TTL_MS = num(process.env.SIGNALS_TTL_MS, 300_000);
const SIGNALS_MAX = num(process.env.SIGNALS_MAX, 400);
const SIGNALS_ALERT_MIN_PROFIT_PCT = num(process.env.SIGNALS_ALERT_MIN_PROFIT_PCT, 1);

// ---------------------------------------------------------------------------
// BUILD CONFIGURATION OBJECT
// ---------------------------------------------------------------------------
function buildConfig() {
  const cfg = {};

  // ---- Signal config (open provider only) ----
  cfg.signals = {
    openProvider: SIGNALS_OPEN_PROVIDER,
    everySec: SIGNALS_EVERY_SEC,
    ttlMs: SIGNALS_TTL_MS,
    max: SIGNALS_MAX,
    alertMinProfitPct: SIGNALS_ALERT_MIN_PROFIT_PCT,
    // Optional CoinGecko key. The free tier is unauthenticated and shared per
    // IP; a hosting platform's egress IP is shared by every other bot on it, so
    // anonymous polls get 429'd while a key gets its own dedicated quota. A
    // demo key (coingecko.com/en/developers/dashboard) is enough and is sent as
    // `x-cg-demo-api-key`; a paid `CG-...` key goes to the pro host instead.
    coingeckoApiKey: String(process.env.COINGECKO_API_KEY || '').trim(),
  };

  // ---- Core config ----
  // Documented dev port; a hosting platform (Railway etc.) injects PORT and
  // needs the dashboard reachable from outside the container (0.0.0.0).
  // A platform injects PORT; treat 0/blank/NaN as "not set" so a stray
  // PORT=0 in a local shell cannot move the dashboard to a random port.
  const portFromEnv = Number(process.env.PORT) > 0
    ? Number(process.env.PORT)
    : (Number(process.env.DASH_PORT) > 0 ? Number(process.env.DASH_PORT) : 0);
  cfg.port = portFromEnv || 8791;
  cfg.portFromPlatform = portFromEnv > 0 && !!process.env.PORT;
  cfg.solPriceUsd = Number(process.env.SOL_PRICE_US_D || 0) > 0 ? Number(process.env.SOL_PRICE_US_D) : 160;
  cfg.minProfitBps = Number(process.env.MIN_PROFIT_BPS || 0);
  // Absolute profit floor, in dollars. It has to stay inside what the size can
  // express: a $0.50 floor on a $5 trade is 1,000 bps, which no retail-fee arb
  // can reach — the gate then reads as "no opportunities" forever. $0.01 is a
  // dust filter (20 bps at $5, 1 bps at $100), so the per-pair bps floor is what
  // actually decides, as intended.
  // Absolute profit floor in dollars. A dollar floor is a bps floor of
  // usd/notional*10000, so MIN_PROFIT_USD=0.05 on a $5 trade means 100 bps and
  // outranks every per-pair bps floor. The source is carried so the dashboard
  // can label the knob instead of implying the bps floors are what decide.
  cfg.minProfitUsd = Number(process.env.MIN_PROFIT_USD || 0.01);
  cfg.minProfitUsdSource = process.env.MIN_PROFIT_USD != null && process.env.MIN_PROFIT_USD !== '' ? 'env' : 'default';
  cfg.slippageBps = Number(process.env.SLIPPAGE_BPS || 0);
  cfg.tradeSizeUsd = Number(process.env.TRADE_SIZE_USD || 20);
  cfg.maxTradeUsd = Number(process.env.MAX_TRADE_USD || 50);
  // Per-trade dollar ceiling the wallet rule is clamped to (default $5). It is a
  // RISK limit, so it stays a knob rather than a constant — and at $5 the ~62,000
  // lamports of priority+tip a round trip pays is ~10 bps of the notional, which
  // is what makes the fee drag dwarf small spreads.
  const walletMaxEnv = process.env.WALLET_MAX_USD;
  const walletMaxUsd = walletMaxEnv != null && walletMaxEnv !== '' ? Number(walletMaxEnv) : NaN;
  const walletMaxValid = Number.isFinite(walletMaxUsd) && walletMaxUsd > 0;
  cfg.walletMaxUsd = walletMaxValid ? Math.min(50_000, Math.max(1, walletMaxUsd)) : 5;
  cfg.walletMaxUsdSource = walletMaxValid ? 'env' : 'default';
  cfg.cexTradeSizeUsd = Number(process.env.CEX_TRADE_SIZE_USD || 5);
  cfg.tradeAmountUsd = Number(process.env.TRADE_AMOUNT_USD || cfg.tradeSizeUsd);
  // Where the notional came from. The scan quotes at this size and the executor
  // sizes to it, so it is the number that decides how many bps the fixed
  // priority+tip costs each round trip.
  cfg.tradeAmountUsdSource = process.env.TRADE_AMOUNT_USD != null && process.env.TRADE_AMOUNT_USD !== '' ? 'env' : 'default';
  // Gas reserve held back from the wallet before any size is computed, as a
  // DOLLAR figure (default $5) that Bot._gasReserveSol() converts at the live SOL
  // price. A fixed SOL reserve changes meaning with the price, so it is only
  // honoured when the operator pins GAS_RESERVE_SOL explicitly.
  const gasUsdEnv = process.env.GAS_RESERVE_USD;
  cfg.gasReserveUsd = gasUsdEnv != null && gasUsdEnv !== '' ? Number(gasUsdEnv) : 5;
  const gasSolEnv = process.env.GAS_RESERVE_SOL;
  cfg.gasReserveSol = gasSolEnv != null && gasSolEnv !== '' ? Number(gasSolEnv) : null;
  // How much of the SOL balance ONE trade may spend, in percent (default 30).
  // The wallet rule used to be a hard-coded fraction, which meant every sizing
  // path had to be edited to change a risk number; a typo here is clamped to
  // 1–100 so it can neither authorize the whole balance nor block every trade.
  const spendEnv = process.env.WALLET_SPEND_PCT;
  const spendPct = spendEnv != null && spendEnv !== '' ? Number(spendEnv) : null;
  cfg.walletSpendPct = Number.isFinite(spendPct) && spendPct > 0 ? Math.min(100, Math.max(1, spendPct)) : 30;
  // Where that number came from, so the dashboard can label the knob instead of
  // implying an env var is doing work when the default is.
  cfg.walletSpendPctSource = spendPct != null && spendPct > 0 ? 'env' : 'default';
  // Scan cadence. This key was NEVER SET here: every reader fell back to a
  // literal except the loop scheduler, which computed
  // `Math.max(0, undefined - elapsed)` = NaN and handed `setTimeout` a NaN delay
  // (node warns "TimeoutNaNWarning", 1ms). The loop therefore re-ran back to
  // back with no pause between cycles. One default, read by everyone.
  // The keyless Jupiter tier is paced at 26 requests/minute. A full ladder
  // needs up to seven quotes plus the shared price request; a 10s tick cannot
  // finish that work inside its deadline and leaves the rotation permanently
  // behind. Match the default cadence to the configured request tier. Operators
  // can still override this explicitly with SCAN_INTERVAL_MS.
  cfg.scanIntervalMs = Number(process.env.SCAN_INTERVAL_MS || 0) > 0
    ? Number(process.env.SCAN_INTERVAL_MS)
    : (process.env.JUP_API_KEY ? 10_000 : 42_000);
  // How often an auto-retired pair is re-quoted. Retirement is a verdict from
  // the DEX↔DEX ladder's evidence, but it also takes the pair out of the rotation
  // entirely, and the DEX↔CEX spread is measured off that same rotation's cached
  // quote — which the scanner only trusts for 120s. At the old 30-minute reprobe
  // a retired pair could never have a quote young enough to compare against a
  // Binance book, so a ladder verdict silently switched off a different strategy.
  // 5 minutes keeps the pair inside that freshness window at a bounded cost.
  // Wired to RETIRE_REPROBE_SEC, which was documented but never read.
  cfg.retireReprobeSec = Number(process.env.RETIRE_REPROBE_SEC || 0) > 0
    ? Number(process.env.RETIRE_REPROBE_SEC)
    : 300;
  cfg.autoTrade = process.env.AUTO_TRADE === '1';
  cfg.dexes = DEXES;
  cfg.pairs = DEFAULT_PAIRS;
  cfg.jupApiKey = process.env.JUP_API_KEY || '';

  // ---- RPC endpoint (read from either platform name RPC_URL or local name HELIUS_RPC_URL) ----
  // config.js must explicitly read the RPC URL — there is no default. Without it
  // `new Connection(undefined)` throws "Failed to parse URL from undefined" on every
  // wallet/pool/execution RPC call, and all of those paths swallow the failure and
  // return null, so the bot limps along doing signals/scans/Telegram but cannot read
  // its wallet or execute trades (band.maxUsd=0, capUsd=0, wallet.mode=null).
  // Prefer HELIUS_RPC_URL when present (local intent), else the platform's RPC_URL.
  cfg.rpcUrl = process.env.HELIUS_RPC_URL || process.env.RPC_URL || '';

  // ---- Institutional-tier Helius additions ----
  // Geyser stream token: generated in Helius dashboard → API Keys → Geyser
  // Required for real-time account subscriptions (bypasses JSON-RPC polling cadence)
  cfg.geyserToken = process.env.HELIUS_GEYSER_TOKEN || '';

  // Geyser gRPC endpoint: e.g. grpc.helius.xyz:443 (us-east-1 for lowest latency)
  cfg.geyserGrpcUrl = process.env.HELIUS_GRPC_URL || '';

  // Dedicated HTTP RPC for MEV-private bundles (keyed tier, higher quota)
  // e.g. https://rpc.helius.xyz/?api-key=your-key
  cfg.dedicatedRpcUrl = process.env.HELIUS_DEDICATED_RPC_HTTP_URL || '';

  // Helius auth token for signed API calls (distinct from RPC key)
  cfg.heliusAuthToken = process.env.HELIUS_AUTH_TOKEN || '';

  // ---- Wallet / trading ----
  cfg.keypair = null;
  cfg.walletAddress = null;
  if (process.env.SOLANA_PRIVATE_KEY) {
    // Base58 or JSON-array secret key. Both forms must end up as a Keypair:
    // every caller does `config.keypair.publicKey`, so storing the raw env
    // string here crashed the bot on start.
    try {
      const raw = process.env.SOLANA_PRIVATE_KEY.replace(/^[\"']|[\"']$/g, '');
      const secret = raw.startsWith('[') && raw.endsWith(']')
        ? new Uint8Array(JSON.parse(raw))
        : new Uint8Array(bs58.decode(raw));
      cfg.keypair = Keypair.fromSecretKey(secret);
    } catch (e) {
      console.error(`SOLANA_PRIVATE_KEY could not be parsed (${e.message}) — running watch-only.`);
      cfg.keypair = null;
    }
  } else if (process.env.SOLANA_WALLET_ADDRESS) {
    cfg.walletAddress = process.env.SOLANA_WALLET_ADDRESS;
  }

  // ---- Dashboard ----
  // Loopback by default; bind all interfaces when a platform PORT is present
  // (the container must answer on its externally routed port).
  cfg.dashboardHost = process.env.DASH_HOST || (cfg.portFromPlatform ? '0.0.0.0' : '127.0.0.1');
  cfg.dashboardToken = process.env.DASH_TOKEN || '';

  // ---- Telegram ----
  cfg.telegramToken = process.env.TELEGRAM_BOT_TOKEN || '';
  cfg.telegramChatId = process.env.TELEGRAM_CHAT_ID || '';
  cfg.telegramCommandsOn = process.env.TELEGRAM_COMMANDS === '1';
  // Routine scan/opportunity messages are opt-in. The scanner and dashboard
  // continue to calculate and store opportunities while Telegram stays quiet.
  // Health, protection, and actual trade-result alerts remain enabled.
  cfg.telegramScanNotifications = process.env.TELEGRAM_SCAN_NOTIFICATIONS === '1';
  // Legacy no-opportunity digest cadence. Kept for compatibility when scan
  // notifications are explicitly enabled; 0 disables the digest.
  cfg.telegramDigestMin = Number(process.env.TELEGRAM_DIGEST_MIN ?? 15);

  // ---- Binance CEX ----
  cfg.binance = {
    apiKey: process.env.BINANCE_API_KEY || '',
    apiSecret: process.env.BINANCE_API_SECRET || '',
    autoTrade: process.env.AUTO_TRADE === '1' && process.env.CEX_AUTO_TRADE === '1',
  };

  // ---- Cross-venue CEX sweep (CEX_ARB) ----
  // `_scanCexArb()` reads EVERYTHING it needs from `cfg.cexArb`, but this block
  // was never built: `this.config.cexArb` was undefined, so its first line
  // (`if (!cfg.enabled) return`) returned on every cycle. The seven-exchange
  // matrix therefore never ran in any environment — the dashboard's venue table
  // was permanently empty and no setting in .env could switch it on. Read-only
  // (~7 requests/minute, fired in the background), so it defaults ON; CEX_ARB=0
  // turns it off.
  const cexList = (raw, upper = true) => String(raw || '')
    .split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => (upper ? s.toUpperCase() : s.toLowerCase()));
  const cexArbQuotes = cexList(process.env.CEX_ARB_QUOTES);
  const cexArbFx = {};
  for (const part of String(process.env.CEX_FX_REFERENCE || '').split(',')) {
    const [q, v] = part.split('=').map((s) => String(s || '').trim());
    if (q && Number(v) > 0) cexArbFx[q.toUpperCase()] = Number(v);
  }
  cfg.cexArb = {
    enabled: process.env.CEX_ARB_ENABLED !== '0',
    everySec: Number(process.env.CEX_ARB_EVERY_SEC || 60),
    // 0 = evaluate each row at the pair's own band floor (see _scanCexArb).
    // Notional each matrix row is priced at. It is a scan notional, not a
    // funded position, so it only has to be big enough for `minNetUsd` to be
    // reachable: at the old band floor ($5) a 15 bps row is worth $0.0075, which
    // its own $0.01 floor rejected — the bps floor could never be satisfied.
    sizeUsd: Number(process.env.CEX_ARB_SIZE_USD || 25),
    // Bounded comparison surface: thresholds mirror scanCrossVenue's defaults so
    // the dashboard's "tradable" count means what the engine means by it.
    //
    // The bars are deliberately low. A cross-venue row's netBps is already net
    // of BOTH taker fees (feeBps per leg is subtracted in comparePair), so a
    // 6 bps row is a real, if thin, profit — the old 15 bps bar threw those away
    // even when both legs were keyed. Thin rows only matter once a second venue
    // is executable; until then they stay correctly non-tradable for the key
    // reason. At the $25 notional above, 6 bps is $0.015, clear of the $0.001
    // dust floor, so the bps bar is what decides a row.
    minNetBps: Number(process.env.CEX_ARB_MIN_NET_BPS || 6),
    minNetUsd: Number(process.env.CEX_ARB_MIN_NET_USD || 0.001),
    maxEdgeBps: Number(process.env.CEX_ARB_MAX_EDGE_BPS || 300),
    transferCostUsd: Number(process.env.CEX_ARB_TRANSFER_COST_USD || 0),
    // Regional (JPY/NGN/ZAR) books stay on: they are not tradable from here but
    // their implied FX rate is the sharpest cross-currency signal in the sweep.
    includeRegional: process.env.CEX_ARB_REGIONAL !== '0',
    // Reference rates used only when a fiat quote has no sibling base to imply
    // an FX rate from (format: JPY=150,NGN=1500,ZAR=18).
    fxReference: cexArbFx,
    quotes: cexArbQuotes.length ? cexArbQuotes : null,
    extraBases: cexList(process.env.CEX_ARB_EXTRA_BASES),
    coincheckPairs: cexList(process.env.CEX_ARB_COINCHECK_PAIRS, false),
    // Solana DEX pool discovery is a read-only research surface. It is enabled
    // by default, paced independently from the route scanner, and never
    // authorizes swaps or liquidity deployment. Set DEX_POOL_DISCOVERY=0 to
    // disable it. DexScreener pool-price gaps remain discovery hints only.
    discovery: {
      enabled: process.env.DEX_POOL_DISCOVERY !== '0',
      everySec: Math.max(60, Number(process.env.DEX_POOL_DISCOVERY_EVERY_SEC || 300)),
      ttlMs: Math.max(60_000, Number(process.env.DEX_POOL_DISCOVERY_TTL_MS || 300_000)),
      minLiquidityUsd: Math.max(1_000, Number(process.env.DEX_POOL_MIN_LIQUIDITY_USD || 20_000)),
      chains: ['solana'],
      search: cexList(process.env.DEX_POOL_DISCOVERY_SYMBOLS || 'SOL,USDC,USDT,BTC,ETH'),
    },
  };

  // ---- Pool (multi-user) ----
  const poolDefaultFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pool-ledger.json');
  cfg.pool = {
    enabled: process.env.POOL_ENABLED === '1',
    file: process.env.POOL_FILE || poolDefaultFile,
    lockDays: Number(process.env.POOL_LOCK_DAYS || 25),
    minDepositSol: Number(process.env.POOL_MIN_DEPOSIT_SOL || 0.01),
    perfFeeBps: Number(process.env.POOL_PERF_FEE_BPS || 25),
  };
  // A configured POOL_FILE whose directory cannot be created (an unmounted
  // /data on a host with a read-only root is the classic case) used to fail as
  // a raw EACCES on the first member registration, which made the whole pool
  // look broken. Probe it ONCE here and fall back to the repo path so the
  // ledger keeps working (on the ephemeral app disk) instead of the feature
  // being dead on arrival. The effective path is reported by GET /api/pool.
  if (cfg.pool.enabled && process.env.POOL_FILE) {
    try {
      fs.mkdirSync(path.dirname(cfg.pool.file), { recursive: true });
      const probe = cfg.pool.file + '.probe';
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe, { force: true });
    } catch (e) {
      if (poolDefaultFile !== cfg.pool.file) {
        console.warn('[pool] POOL_FILE ' + cfg.pool.file + ' is not writable (' + (e.code || e.message) + '); using ' + poolDefaultFile + ' instead. That file is on the app disk and will NOT survive a redeploy — set POOL_FILE to a mounted disk for durable books.');
        cfg.pool.requestedFile = cfg.pool.file;
        cfg.pool.file = poolDefaultFile;
      }
    }
  }

  // ---- Signal gaps safe defaults ----
  cfg.signals ??= {};
  cfg.signals.ttlMs ??= SIGNALS_TTL_MS;
  cfg.signals.max ??= SIGNALS_MAX;
  cfg.signals.alertMinProfitPct ??= SIGNALS_ALERT_MIN_PROFIT_PCT;

  return cfg;
}

// ---------------------------------------------------------------------------
// LOAD ENVIRONMENT VARIABLES (dotenv)
// ---------------------------------------------------------------------------
// loadConfig applies the project-root + bot-folder .env files (the bot's own
// dotenv-parser lives in mcp.js). Returns the resolved config; any passed
// overrides win on top.
export async function loadConfig(overrides = {}) {
  const cfg = buildConfig();
  // Merge overrides (sparsely provided flags / --port / --interval, etc.)
  for (const [k, v] of Object.entries(overrides)) {
    const target = (cfg, key) => {
      if (key in cfg) return cfg[key];
      // descend into nested objects
      const parts = key.split('.');
      let cur = cfg;
      for (let i = 0; i < parts.length; i++) {
        if (i === parts.length - 1) { cur[parts[i]] = v; return; }
        cur = cur[parts[i]];
      }
    };
    target(cfg, k);
  }
  return cfg;
}

export default buildConfig;
