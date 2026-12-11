import { MINTS, DECIMALS as SYMBOL_DECIMALS } from './config.js';

/** Number of decimal places for known mints (Jupiter amounts are raw integer units).
 *
 * DERIVED from config's symbol table, never maintained by hand. This module used
 * to keep its own copy that listed 11 mints and fell back to 9 decimals for
 * everything else, so RAY/ORCA/JLP/PYTH (6 decimals) were converted at 9 — a
 * 1000x oversized quote (measured: "5 RAY" became 5000 RAY, ~$7k of notional
 * reported as a 5-token scan). One table, keyed both ways.
 */
export const DECIMALS = Object.fromEntries(
  Object.entries(MINTS)
    .filter(([, mint]) => mint)
    .map(([symbol, mint]) => [mint, SYMBOL_DECIMALS[symbol] ?? 9]),
);

export const SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Convert human units (e.g. 1.5 SOL) to raw integer units for the Jupiter API. */
export function toRawAmount(mint, human) {
  const d = DECIMALS[mint] ?? 9;
  return BigInt(Math.round(Number(human) * 10 ** d)).toString();
}

/** Convert raw integer units back to a human-readable number. */
export function fromRawAmount(mint, raw) {
  const d = DECIMALS[mint] ?? 9;
  return Number(BigInt(raw)) / 10 ** d;
}

/** Basis points helper: 40 bps = 0.4%. */
export function bps(x) { return x / 10_000; }

/** Format a token amount with its symbol for logs/UI. */
export function fmt(n, d = 6) {
  if (n === undefined || n === null || Number.isNaN(n)) return '—';
  const abs = Math.abs(n);
  if (abs !== 0 && abs < 0.001) return n.toExponential(2);
  return n.toLocaleString('en-US', { maximumFractionDigits: d });
}

export function shortKey(k) {
  return k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '—';
}

export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function nowIso() { return new Date().toISOString(); }

/**
 * Pacing helper: spreads calls to stay under a requests-per-minute budget.
 *
 * The interval is ADAPTIVE. The configured rate is a target, not the truth:
 * Jupiter's gateway answers 429 ("[API Gateway] Too many requests") well below
 * the documented quota, and holding a fixed rate through a 429 storm is what
 * left the board showing nothing but old quotes. `slowDown()` halves the rate
 * when the server pushes back, `speedUp()` creeps back toward the configured
 * rate after a run of clean answers.
 */
export class RateLimiter {
  constructor(maxPerMinute) {
    this.baseInterval = 60_000 / Math.max(1, maxPerMinute);
    this.interval = this.baseInterval;
    this.queue = [];
    this.running = false;
  }

  /** Current effective rate (requests/minute) — for the dashboard/ops. */
  get perMinute() {
    return Math.round(60_000 / this.interval);
  }

  /** Server pushed back: halve the rate, never below `minPerMinute`. */
  slowDown(minPerMinute = 6) {
    const slowest = 60_000 / Math.max(1, minPerMinute); // largest allowed interval
    this.interval = Math.min(Math.round(this.interval * 2), slowest);
    return this.perMinute;
  }

  /** A clean answer: creep back toward the configured rate. */
  speedUp(factor = 0.85) {
    this.interval = Math.max(this.baseInterval, Math.round(this.interval * factor));
    return this.perMinute;
  }
  async acquire() {
    return new Promise((resolve) => {
      this.queue.push(resolve);
      this._drain();
    });
  }
  _drain() {
    if (this.running) return;
    this.running = true;
    const next = () => {
      const resolve = this.queue.shift();
      if (!resolve) { this.running = false; return; }
      resolve();
      setTimeout(next, this.interval);
    };
    next();
  }
}
