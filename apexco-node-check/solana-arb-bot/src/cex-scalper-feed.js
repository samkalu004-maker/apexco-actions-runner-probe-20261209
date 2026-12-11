/**
 * Bounded, read-only Binance + MEXC spot scalp feed.
 * Opt-in only: CEX_SCALP_ENABLED=1. Public depth endpoints; Binance market-data-only host; no credentials,
 * signed routes, account endpoints, wallet, signing, or order submission.
 * Emits paper evaluations to stdout only; no funds or orders are involved.
 */
import { evaluatePaperScalp } from './cex-scalper.js';
import fs from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_SYMBOLS = ['BONKUSDT', 'PEPEUSDT', 'FLOKIUSDT'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeDepth(payload, { venue = 'binance', symbol, atMs = Date.now(), feeBps = 10 } = {}) {
  if (!payload || !Array.isArray(payload.asks) || !Array.isArray(payload.bids)) {
    throw new Error('invalid_public_depth_payload');
  }
  return {
    venue,
    symbol: String(symbol || '').toUpperCase(),
    atMs,
    asks: payload.asks.map(([price, qty]) => [Number(price), Number(qty)]),
    bids: payload.bids.map(([price, qty]) => [Number(price), Number(qty)]),
    feeBps,
  };
}

export function evaluatePaperScalpLadder({ entrySnapshots, exitSnapshot, nowMs = Date.now(), sizesUsd = [20, 50, 100], ...options } = {}) {
  const latestEntry = Array.isArray(entrySnapshots) && entrySnapshots.length
    ? [...entrySnapshots].sort((a, b) => Number(a.atMs) - Number(b.atMs)).at(-1)
    : null;
  return sizesUsd.map((sizeUsd) => evaluatePaperScalp({
    ...options,
    entrySnapshots,
    exitSnapshot,
    sizeUsd,
    nowMs,
    entryDecisionAtMs: latestEntry?.atMs ?? nowMs,
  }));
}

async function fetchPublicDepth(venue, symbol, { fetchImpl = fetch, timeoutMs = 4_000, feeBps = 10 } = {}) {
  const base = venue === 'binance' ? 'https://data-api.binance.vision/api/v3/depth' : 'https://api.mexc.com/api/v3/depth';
  const url = new URL(base);
  url.searchParams.set('symbol', String(symbol).toUpperCase());
  url.searchParams.set('limit', '20');
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(venue + '_depth_http_' + response.status);
  const payload = await response.json();
  return normalizeDepth(payload, { venue, symbol, feeBps });
}

export async function fetchBinanceDepth(symbol, options = {}) {
  return fetchPublicDepth('binance', symbol, options);
}

export async function fetchMexcDepth(symbol, options = {}) {
  return fetchPublicDepth('mexc', symbol, options);
}

export async function publishPaperScalpResults(results, { filePath = process.env.CEX_SCALP_RESULTS_PATH || '/tmp/apexco-cex-scalp-results.json', nowMs = Date.now() } = {}) {
  if (!Array.isArray(results)) throw new Error('paper_results_must_be_an_array');
  const safeResults = results.slice(-30).map((result) => ({
    venue: String(result.venue || '').slice(0, 16),
    symbol: String(result.symbol || '').slice(0, 24),
    sizeUsd: Number(result.sizeUsd) || 0,
    netUsd: Number.isFinite(Number(result.netUsd)) ? Number(result.netUsd) : null,
    netBps: Number.isFinite(Number(result.netBps)) ? Number(result.netBps) : null,
    accepted: result.accepted === true,
    reasons: Array.isArray(result.reasons) ? result.reasons.map((reason) => String(reason).slice(0, 80)).slice(0, 4) : [],
    confirmations: Number(result.confirmations) || 0,
    paperOnly: true,
    liveOrderSent: false,
    evaluatedAt: new Date(nowMs).toISOString(),
  }));
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = filePath + '.' + process.pid + '.tmp';
  await fs.writeFile(temporaryPath, JSON.stringify({ generatedAt: new Date(nowMs).toISOString(), results: safeResults }), { mode: 0o600 });
  await fs.rename(temporaryPath, filePath);
}

async function runSymbol(venue, symbol, options = {}) {
  const feeBps = Number(options[venue + 'FeeBps'] ?? options.feeBps ?? 10);
  const fetchDepth = venue === 'binance' ? fetchBinanceDepth : fetchMexcDepth;
  const intervalMs = Math.max(1_000, Number(options.intervalMs || 1_000));
  const holdMs = Math.min(10_000, Math.max(2_000, Number(options.holdMs || 5_000)));
  const snapshots = [];
  for (let i = 0; i < 3; i += 1) {
    snapshots.push(await fetchDepth(symbol, { feeBps }));
    if (i < 2) await sleep(intervalMs);
  }
  await sleep(holdMs);
  const exitSnapshot = await fetchDepth(symbol, { feeBps });
  const results = evaluatePaperScalpLadder({
    entrySnapshots: snapshots,
    exitSnapshot,
    nowMs: Date.now(),
    sizesUsd: [20, 50, 100],
    minConfirmations: 3,
    minConfirmSpanMs: 2_000,
    maxConfirmSpanMs: 4_000,
    maxHoldMs: holdMs + 1_000,
    maxEntryAgeMs: 5_000,
    maxExitAgeMs: 2_000,
    minBaseQty: 10,
    minNetUsd: 0.02,
    minNetBps: 10,
    slippageBufferBps: 5,
  });
  try {
    await publishPaperScalpResults(results.map((result) => ({ ...result, venue, symbol })));
  } catch (error) {
    console.warn('[cex-scalp-paper] dashboard result publish failed:', String(error?.message || error));
  }
  for (const result of results) {
    console.info('[cex-scalp-paper]', JSON.stringify({ ...result, venue, symbol, feed: venue + '_public_depth' }));
  }
}

export async function runCexScalper({ symbols = DEFAULT_SYMBOLS, ...options } = {}) {
  const allowed = new Set(DEFAULT_SYMBOLS.concat(
    String(process.env.CEX_SCALP_SYMBOLS || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
  ));
  const selected = [...new Set(symbols.map((s) => String(s).toUpperCase()))].filter((s) => allowed.has(s));
  if (!selected.length) throw new Error('no_allowlisted_scalp_symbols');
  const venues = ['binance', 'mexc'];
  console.info('[cex-scalp-paper] read-only Binance/MEXC depth worker started; symbols=' + selected.join(','));
  while (true) {
    for (const venue of venues) for (const symbol of selected) {
      try {
        await runSymbol(venue, symbol, options);
      } catch (error) {
        console.warn('[cex-scalp-paper] feed/evaluation unavailable venue=' + venue + ' symbol=' + symbol + ' reason=' + String(error?.message || error));
      }
    }
    await sleep(Math.max(5_000, Number(options.cooldownMs || 10_000)));
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  if (process.env.CEX_SCALP_ENABLED !== '1') {
    console.info('[cex-scalp-paper] disabled; set CEX_SCALP_ENABLED=1 to enable read-only paper feed');
  } else {
    runCexScalper().catch((error) => {
      console.error('[cex-scalp-paper] fatal:', error?.message || error);
      process.exitCode = 1;
    });
  }
}
