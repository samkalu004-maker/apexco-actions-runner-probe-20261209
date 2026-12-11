/**
 * Pool share ledger — DEPOSITS.md "Option A / Phase 1".
 *
 * One wallet trades; liabilities are tracked per depositor as shares of the
 * pool's NAV (the sSOL/fund-NAV pattern):
 *
 *   sharePrice  = navUsd / totalShares          (price at mint/redeem time)
 *   sharesMinted= depositUsd / sharePrice
 *   memberValue = shares × sharePrice
 *
 * Pro-rata profit (and loss) falls out of the math: a deposit after a winning
 * week buys fewer shares, a loss hurts every shareholder proportionally. The
 * ledger NEVER holds keys and NEVER moves money — it records what the chain
 * and the operator tell it:
 *
 *   - deposits are CREDITED by `scanDeposits()` after N confirmations of an
 *     incoming SOL transfer to the pool wallet carrying the member's code as
 *     memo (or assigned later by the operator when no code was attached);
 *   - withdrawals are REQUESTED by a member (locked until depositTime + 25d),
 *     APPROVED and marked PAID by the operator after the payout tx lands.
 *
 * Trust model (read DEPOSITS.md): this file is the custodian's books. It is
 * private, gitignored state — the operator can lie about it, which is why the
 * recommended launch is invite-only with published terms. Nothing here is a
 * substitute for that.
 *
 * Invariants enforced on every mutation (a violated invariant throws):
 *   1. totalShares ≥ 0, navUsd ≥ 0
 *   2. every member's shares ≥ 0
 *   3. Σ(member value) ≤ navUsd + ε (nobody can own more than the pool holds)
 *   4. a deposit code credits at most once per signature
 *   5. navUsd == Σdeposits − Σpayouts + profitUsd (the books balance)
 * Withdrawals only BURN shares, so (3) cannot drift upward from redemptions.
 *
 * ── WHY THE NAV IS A BOOK, NOT A WALLET SNAPSHOT ──────────────────────────
 * The old model re-valued the wallet every minute and called that the NAV.
 * That made the pool's "profit" a function of things that are NOT trading
 * profit — the SOL price, the operator's own money in the same wallet, an
 * unrelated transfer — while the bot reported its own realized P&L from the
 * on-chain SOL delta. The two numbers disagreed, and the difference was
 * impossible to explain to a member ("the pool says +$12, the bot says +$9").
 *
 * Now the ledger books the bot's REALIZED profit as it happens
 * (`assignProfit`), and NAV is derived:
 *
 *     navUsd = Σdeposits − Σpayouts + profitUsd
 *
 * The identity is asserted on every mutation, so the pool's profit and the
 * bot's profit are the same number by construction — there is nothing left
 * to reconcile. The wallet's live value is still read every poll, but only as
 * a SOLVENCY check (is the wallet still holding the members' money?) and as
 * the inventory mark; it never silently rewrites the books.
 */
import fs from 'node:fs';
import path from 'node:path';
import { queueSupabaseState } from './supabase-state.js';
import bs58 from './bs58.js';

const EPS = 1e-6; // USD rounding tolerance for invariant 3

/** SPL memo program — the deposit code rides here as the transfer's memo. */
export const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

export const POOL_DEFAULTS = {
  lockDays: 25,
  minDepositSol: 0.1,
  perfFeeBps: 0, // e.g. 2000 = 20% of profit, taken at payout (0 until configured)
  confirmations: 1, // signature must be at least this deep to credit
};

/**
 * Poll the pool wallet for incoming SOL deposits and credit the ledger.
 *
 * Contract with the caller (the Bot): the ledger books the deposit itself, so
 * no wallet valuation is needed to mint a share — the caller only has to
 * supply the SOL price. (`getNavUsd` is still accepted for compatibility with
 * older callers and is simply not used.)
 *
 * Bounded by design: one getSignaturesForAddress per call, getTransaction
 * only for signatures not yet seen, and at most `maxPerCall` credited per
 * poll so an RPC hiccup cannot fan out into a burst.
 *
 * @param {import('./stubs.js').Connection} conn
 * @param {PoolLedger} ledger
 * @param {object} o { poolAddress, solPriceUsd, maxPerCall? }
 * @returns {Promise<{credited: object[], pending: object[], scanned: number}>}
 */
export async function scanDeposits(conn, ledger, { poolAddress, getNavUsd = null, solPriceUsd, maxPerCall = 5 } = {}) {
  if (!poolAddress) throw new Error('scanDeposits: poolAddress required');
  const minLamports = Math.floor(ledger.minDepositSol * 1e9);
  const credited = [];
  const pending = [];

  const since = ledger.data.lastSigCursor || null;
  const rows = await conn.getSignaturesForAddress(poolAddress, { limit: 50, until: since });
  if (!rows.length) return { credited, pending, scanned: 0 };
  if (!ledger.data.lastSigCursor) ledger.data.lastSigCursor = rows[0].signature;

  const fresh = rows.filter((r) => !r.err && !ledger.hasSig(r.signature)).slice(0, maxPerCall * 3);
  for (const r of fresh) {
    if (credited.length >= maxPerCall) break; // the rest stays unseen → next poll
    if ((r.confirmationStatus ?? 'confirmed') === 'processed') continue; // wait for depth
    const tx = await conn.getTransaction(r.signature);
    if (!tx || tx.meta?.err) { ledger.rememberSig(r.signature); continue; } // failed/missing: never revisit
    const [inc] = parseIncoming([{ ...tx, signature: r.signature, err: tx.meta?.err ?? null }], { poolAddress, minLamports });
    if (!inc) { ledger.rememberSig(r.signature); continue; } // outgoing or dust: not a deposit

    const out = await creditOrPark(ledger, inc, { solPriceUsd });
    if (out.credited) credited.push(out.credited);
    if (out.pending) pending.push(out.pending);
  }
  return { credited, pending, scanned: rows.length };
}

/**
 * Credit-or-park ONE incoming transfer. Shared by the RPC poller
 * (scanDeposits) and the Helius webhook (applyHeliusDelivery) so both paths
 * enforce the exact same rules: a known memo-code mints shares at the current
 * share price; anything else is marked seen AND parked visibly (never
 * swallowed, never re-fetched).
 *
 * @param {PoolLedger} ledger
 * @param {{signature, lamports, memo, blockTime}} inc
 * @param {{solPriceUsd}} o
 * @returns {Promise<{credited?: object, pending?: object}>}
 */
export async function creditOrPark(ledger, inc, { solPriceUsd }) {
  const code = (inc.memo || '').trim().toUpperCase();
  const member = /^[A-Z0-9-]{4,32}$/.test(code) ? ledger.member(code) : null;
  const at = inc.blockTime ? new Date(inc.blockTime * 1000).toISOString() : new Date().toISOString();
  if (member) {
    const rec = ledger.creditDeposit({ code: member.code, signature: inc.signature, lamports: inc.lamports, solPriceUsd, at });
    return { credited: { code: member.code, ...rec } };
  }
  ledger.rememberSig(inc.signature);
  if (!ledger.data.pending.some((p) => p.signature === inc.signature)) {
    const row = { signature: inc.signature, lamports: inc.lamports, sol: inc.lamports / 1e9, memo: inc.memo ?? null, at };
    ledger.data.pending.push(row);
    ledger.save();
    return { pending: row };
  }
  return {};
}

/**
 * Pure parser for a Helius ENHANCED webhook delivery (a JSON array of
 * transaction objects — see helius.dev/docs/webhooks). Fixture-testable, same
 * output shape as parseIncoming's rows: { signature, lamports, memo, blockTime }.
 *
 * - incoming = the pool's `nativeBalanceChange` (lamports, accountData) > min
 *   — outgoing transfers, dust and unrelated accounts all drop out
 * - the deposit code rides the SPL memo instruction; Helius renders it either
 *   as a parsed string or as base58-encoded instruction data, both accepted
 * - `transactionError` transactions never count (Helius omits failed txs from
 *   enhanced deliveries, but defense in depth)
 *
 * @param {Array|object} payload  raw webhook body
 * @param {{poolAddress: string, minLamports?: number}} o
 */
export function parseHelius(payload, { poolAddress, minLamports = 0 } = {}) {
  if (!poolAddress) throw new Error('parseHelius: poolAddress required');
  const rows = Array.isArray(payload) ? payload : [payload];
  const out = [];
  for (const tx of rows) {
    if (!tx?.signature || tx.transactionError) continue;
    const acct = (tx.accountData ?? []).find((a) => a?.account === poolAddress);
    const lamports = Number(acct?.nativeBalanceChange ?? 0);
    if (!(lamports > minLamports)) continue;
    let memo = null;
    for (const ix of tx.instructions ?? []) {
      if (ix?.programId !== MEMO_PROGRAM && ix?.program !== 'spl-memo') continue;
      if (typeof ix.parsed === 'string' && ix.parsed.trim()) { memo = ix.parsed.trim(); break; }
      if (typeof ix.data === 'string') {
        try { memo = Buffer.from(bs58.decode(ix.data)).toString('utf8').trim() || null; break; } catch { /* not a memo payload */ }
      }
    }
    out.push({ signature: tx.signature, lamports, memo, blockTime: tx.timestamp ?? null });
  }
  return out;
}

/**
 * Apply one Helius webhook delivery to the ledger. Idempotent by signature:
 * webhook redeliveries (Helius retries on non-2xx) and the 60s RPC poller
 * share the ledger's seen-signature ring, so whichever path observes a
 * transfer first wins and the other skips it — instant confirmation without
 * double-crediting, and the poller stays as the backstop for missed pushes.
 *
 * @param {PoolLedger} ledger
 * @param {Array|object} payload  raw Helius enhanced delivery
 * @param {{poolAddress, solPriceUsd, maxPerCall?}} o
 * @returns {Promise<{credited: object[], pending: object[], scanned: number}>}
 */
export async function applyHeliusDelivery(ledger, payload, { poolAddress, solPriceUsd, maxPerCall = 10 } = {}) {
  if (!poolAddress) throw new Error('applyHeliusDelivery: poolAddress required');
  const minLamports = Math.floor(ledger.minDepositSol * 1e9);
  const credited = [];
  const pending = [];
  const rows = parseHelius(payload, { poolAddress, minLamports });
  for (const inc of rows) {
    if (credited.length >= maxPerCall) break; // bounded like the poller
    if (ledger.hasSig(inc.signature)) continue; // redelivery or already polled
    const out = await creditOrPark(ledger, inc, { solPriceUsd });
    if (out.credited) credited.push(out.credited);
    if (out.pending) pending.push(out.pending);
  }
  return { credited, pending, scanned: rows.length };
}

/** Ugly but required: a fresh, empty ledger that round-trips through JSON. */
export function emptyLedger() {
  return {
    version: 2,
    createdAt: new Date().toISOString(),
    navUsd: 0,
    navAt: null,
    // Realized trading profit assigned to the pool. NAV is DERIVED from it
    // (see the header), which is what makes the pool's profit and the bot's
    // profit the same number instead of two systems that drift.
    profitUsd: 0,
    pnl: [], // [{ at, usd, pair, ref, kind }] — bounded ring of profit events
    totalShares: 0,
    members: [], // { code, label, createdAt, shares, deposits[], withdrawals[] }
    seenSigs: [], // credited signatures (bounded ring)
    lastSigCursor: null, // newest signature already walked past
  };
}

export class PoolLedger {
  /**
   * @param {object} opts
   * @param {string} [opts.file]      persistence path (POOL_FILE); omit = memory only
   * @param {number} [opts.lockDays]  deposit lock (default 25)
   * @param {number} [opts.perfFeeBps] fee on profit at payout (default 0)
   * @param {number} [opts.minDepositSol] smallest credited deposit
   */
  constructor({ file = null, lockDays = POOL_DEFAULTS.lockDays, perfFeeBps = POOL_DEFAULTS.perfFeeBps, minDepositSol = POOL_DEFAULTS.minDepositSol } = {}) {
    this.file = file;
    this.lockDays = Number(lockDays) > 0 ? Number(lockDays) : POOL_DEFAULTS.lockDays;
    this.perfFeeBps = Math.max(0, Number(perfFeeBps) || 0);
    this.minDepositSol = Number(minDepositSol) > 0 ? Number(minDepositSol) : POOL_DEFAULTS.minDepositSol;
    this.data = emptyLedger();
    this._load();
    if (!Array.isArray(this.data.pending)) this.data.pending = [];
    this._pending = this.data.pending; // alias: memo-less transfers awaiting operator assignment
  }

  _load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j && (j.version === 1 || j.version === 2) && Array.isArray(j.members)) this.data = j;
      else return;
      if (!Array.isArray(this.data.pnl)) this.data.pnl = [];
      if (this.data.version === 1) this._migrateV1();
    } catch (e) {
      // A corrupt ledger must not silently reset custody books: fail loud.
      throw new Error(`pool ledger at ${this.file} is unreadable: ${e.message}`);
    }
  }

  /**
   * v1 → v2 migration. A v1 ledger's NAV came from the wallet snapshot, so its
   * "retained P&L" (nav − capital in + capital out) is exactly what the new
   * book calls `profitUsd`. Seeding it with that number keeps every member's
   * equity and the share price unchanged across the upgrade — the books stop
   * drifting from here on.
   */
  _migrateV1() {
    let deposits = 0;
    let payouts = 0;
    for (const m of this.data.members ?? []) {
      for (const d of m.deposits ?? []) deposits += Number(d.usd) || 0;
      for (const w of m.withdrawals ?? []) {
        if (w.status === 'paid') payouts += Number(w.payoutUsd ?? w.usd) || 0;
      }
    }
    const capitalNet = deposits - payouts;
    const retained = (Number(this.data.navUsd) || 0) - capitalNet;
    this.data.profitUsd = Number(retained.toFixed(8));
    this.data.pnl = [{
      at: this.data.navAt ?? new Date().toISOString(),
      usd: Number(retained.toFixed(8)),
      pair: null,
      ref: 'migration',
      kind: 'opening',
    }];
    this.data.version = 2;
  }

  save() {
    const snapshot = JSON.parse(JSON.stringify(this.data));
    if (!this.file) {
      queueSupabaseState('pool', snapshot);
      return;
    }
    const tmp = this.file + '.tmp';
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2));
      fs.renameSync(tmp, this.file); // atomic: a crash mid-write cannot truncate the books
    } catch (e) {
      throw new Error('pool ledger at ' + this.file + ' is not writable (' + (e.code || e.message) + '): set POOL_FILE to a writable disk, otherwise members, deposits and withdrawals cannot be recorded');
    }
    queueSupabaseState('pool', snapshot);
  }

  /* ----------------------------- NAV / shares ---------------------------- */

  /**
   * Re-anchor the books on an externally known NAV.
   *
   * The delta is booked as an explicit profit event, so the identity
   * `navUsd == capitalNet + profitUsd` keeps holding — a re-anchor can never
   * smuggle money into the books without leaving a trace. Prefer
   * `assignProfit` (the trading path); this is the operator's escape hatch
   * after moving money in or out of the pool wallet by hand.
   */
  setNav(navUsd) {
    const v = Number(navUsd);
    if (!Number.isFinite(v) || v < 0) throw new Error(`setNav: invalid NAV ${navUsd}`);
    const delta = v - (Number(this.data.navUsd) || 0);
    if (Math.abs(delta) < 1e-9) return this.data.navUsd;
    this.assignProfit({ usd: delta, kind: 'nav-adjust', ref: 'setNav' });
    return this.data.navUsd;
  }

  /**
   * Book the bot's REALIZED profit (or loss) into the pool.
   *
   * This is the single place where trading P&L enters the members' books, so
   * "the bot's profit" and "the profit assigned to the member pool" are the
   * same number — there is no second accounting system to reconcile against.
   *
   * @param {object} p { usd, pair?, ref?, kind?, at? }
   * @returns {object} the booked event
   */
  assignProfit({ usd, pair = null, ref = null, kind = 'trade', at = null } = {}) {
    const v = Number(usd);
    if (!Number.isFinite(v)) throw new Error('assignProfit: usd must be a finite number');
    const event = {
      at: at ?? new Date().toISOString(),
      usd: Number(v.toFixed(8)),
      pair: pair ? String(pair).slice(0, 40) : null,
      ref: ref ? String(ref).slice(0, 80) : null,
      kind: String(kind).slice(0, 24),
    };
    this.data.profitUsd = Number(((Number(this.data.profitUsd) || 0) + event.usd).toFixed(8));
    this.data.navUsd = Number(Math.max(0, (Number(this.data.navUsd) || 0) + event.usd).toFixed(8));
    this.data.navAt = event.at;
    this.data.pnl.push(event);
    if (this.data.pnl.length > 500) this.data.pnl.splice(0, this.data.pnl.length - 500);
    // A loss that wipes the pool out cannot be expressed as a smaller share
    // price (price = nav/shares would go negative), so the claims are written
    // off explicitly instead of being silently carried.
    if (this.data.navUsd <= 0 && this.data.totalShares > 0) {
      for (const m of this.data.members) m.shares = 0;
      this.data.totalShares = 0;
      this.data.wipedAt = event.at;
    }
    this._assert();
    this.save();
    return event;
  }

  /** USD price of one share; 0 shares ⇒ 1 (bootstrap: first deposit mints 1:1). */
  sharePrice() {
    if (!(this.data.totalShares > 0)) return 1;
    return this.data.navUsd / this.data.totalShares;
  }

  /* ------------------------------ members -------------------------------- */

  /** Create (or return) a member bucket keyed by its deposit code/memo. */
  ensureMember(code, label = '') {
    const c = String(code || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{4,32}$/.test(c)) throw new Error('member code must be 4-32 chars of A-Z 0-9 -');
    let m = this.data.members.find((x) => x.code === c);
    if (!m) {
      m = { code: c, label: String(label || '').slice(0, 80), createdAt: new Date().toISOString(), shares: 0, deposits: [], withdrawals: [] };
      this.data.members.push(m);
      this.save();
    }
    return m;
  }

  member(code) {
    const c = String(code || '').trim().toUpperCase();
    return this.data.members.find((x) => x.code === c) ?? null;
  }

  /**
   * Issue a NEW member code from the member portal.
   *
   * This is the missing half of the portal's access model: the page could only
   * look a code up, so every code had to be minted by hand and a visitor with
   * no code had no way in. Registering creates the ledger bucket (shares 0 —
   * no money moves here) and returns the code, which the visitor then uses as
   * their deposit memo. Codes are unguessable-ish (Crockford base32, no
   * I/L/O/U/0/1) and checked for collision against the whole ledger.
   *
   * A cap keeps an open endpoint from minting unbounded buckets: the code is a
   * bearer handle, so a flood would be a cheap way to fill the persisted file.
   *
   * @param {object} [o] { label?, maxMembers? }
   * @returns {object} the created member record
   */
  registerMember({ label = '', maxMembers = 0 } = {}) {
    const cap = Number(maxMembers) > 0 ? Number(maxMembers) : 0;
    if (cap && this.data.members.length >= cap) {
      throw new Error(`registerMember: member cap (${cap}) reached`);
    }
    const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
    const used = new Set(this.data.members.map((m) => m.code));
    let code = null;
    for (let attempt = 0; attempt < 50 && !code; attempt++) {
      let tail = '';
      for (let i = 0; i < 6; i++) tail += alphabet[Math.floor(Math.random() * alphabet.length)];
      const candidate = `APX-${tail}`;
      if (!used.has(candidate)) code = candidate;
    }
    if (!code) throw new Error('registerMember: could not allocate a unique code');
    return this.ensureMember(code, label);
  }

  /** Member equity in USD at the current NAV. */
  equityUsd(member) {
    return member.shares * this.sharePrice();
  }

  /* ----------------------------- deposits -------------------------------- */

  /**
   * Credit a confirmed deposit: mints shares at the CURRENT share price.
   *
   * The ledger books the deposit itself (`navUsd += usd`), so the caller does
   * NOT have to value the wallet first: no extra RPC read, and no way for a
   * stale or broken wallet snapshot to misprice a member's shares. The
   * `navUsd` argument is still accepted (older callers pass it) but is no
   * longer used to set the NAV.
   *
   * @param {object} d { code, signature, lamports, solPriceUsd, at? , label? }
   * @returns {object} the deposit record { shares, usd, lockedUntil, ... }
   */
  creditDeposit({ code, signature, lamports, solPriceUsd, navUsd = null, at = null, label = '', alreadySeen = false }) {
    const lamportsNum = Number(lamports);
    if (!Number.isFinite(lamportsNum) || lamportsNum <= 0) throw new Error('creditDeposit: lamports must be > 0');
    const sol = lamportsNum / 1e9;
    if (sol < this.minDepositSol) throw new Error(`creditDeposit: ${sol} SOL below minimum ${this.minDepositSol}`);
    const sig = String(signature || '');
    if (!sig) throw new Error('creditDeposit: signature required');
    // `alreadySeen` is the deliberate path for assigning a parked deposit:
    // the poll marks everything it has looked at, which must not block the
    // operator from crediting it to a member later.
    if (!alreadySeen && this.data.seenSigs.includes(sig)) throw new Error(`creditDeposit: signature ${sig.slice(0, 8)} already credited`);

    const px = Number(solPriceUsd) > 0 ? Number(solPriceUsd) : 0;
    const usd = sol * px;
    if (!(usd > 0)) throw new Error('creditDeposit: a usable solPriceUsd is required to mint shares');

    const m = this.ensureMember(code, label);
    const price = this.sharePrice(); // price BEFORE this deposit lands in NAV
    const shares = price > 0 ? usd / price : usd;
    const startedAt = at ?? new Date().toISOString();
    const lockedUntil = new Date(new Date(startedAt).getTime() + this.lockDays * 86_400_000).toISOString();

    const rec = { signature: sig, at: startedAt, lamports: lamportsNum, sol, usd, shares, priceAtMint: price, lockedUntil, credited: new Date().toISOString() };
    m.deposits.push(rec);
    m.shares += shares;
    this.data.totalShares += shares;
    // The deposit IS the capital event: capital in, NAV up by the same USD.
    // Because the mint used the pre-deposit price, a fair deposit cannot move
    // the share price — the members' existing equity is untouched.
    this.data.navUsd = Number(((Number(this.data.navUsd) || 0) + usd).toFixed(8));
    this.data.navAt = new Date().toISOString();
    this.data.seenSigs.push(sig);
    if (this.data.seenSigs.length > 500) this.data.seenSigs.splice(0, this.data.seenSigs.length - 500);
    this._assert();
    this.save();
    return rec;
  }

  /** Operator assigns a memo-less incoming transfer to a member after the fact. */
  assignDeposit({ signature, code, lamports, solPriceUsd, navUsd, at = null, label = '' }) {
    const rec = this.creditDeposit({ code, signature, lamports, solPriceUsd, navUsd, at, label, alreadySeen: true });
    this.data.pending = this.data.pending.filter((p) => p.signature !== String(signature));
    this._pending = this.data.pending;
    this.save();
    return rec;
  }

  /* ---------------------------- withdrawals ------------------------------ */

  /**
   * Member asks to exit (part of) their position. Enforces the 25-day lock
   * across ALL of the member's deposits (a partial withdraw still leaves
   * shares — the conservative reading of the lock).
   * @returns {object} withdrawal request { id, shares, usd, feeUsd, payoutUsd, requestedAt, status }
   */
  requestWithdraw(code, sharesWanted = null) {
    const m = this.member(code);
    if (!m) throw new Error(`requestWithdraw: unknown member ${code}`);
    if (m.shares <= 0) throw new Error('requestWithdraw: nothing to withdraw');
    const pending = m.withdrawals.find((w) => w.status === 'pending');
    if (pending) throw new Error(`requestWithdraw: request ${pending.id} already pending`);

    const now = Date.now();
    const lockedUntil = m.deposits.reduce((max, d) => Math.max(max, Date.parse(d.lockedUntil) || 0), 0);
    if (now < lockedUntil) {
      const days = ((lockedUntil - now) / 86_400_000).toFixed(1);
      throw new Error(`withdrawals locked for ${days} more day(s) (DEPOSITS.md: 25-day lock)`);
    }

    const shares = sharesWanted == null ? m.shares : Math.min(Number(sharesWanted), m.shares);
    if (!(shares > 0)) throw new Error('requestWithdraw: shares must be > 0');
    const price = this.sharePrice();
    const gross = shares * price;
    // Perf fee applies only to profit beyond the member's cost basis (a loss
    // is never charged). Cost basis of the redeemed slice = what is still
    // un-redeemed: total deposited USD minus USD already paid out, prorated to
    // the shares leaving. Simple, honest, documented in DEPOSITS.md.
    const stillHeld = m.deposits.reduce((s, d) => s + d.usd, 0)
      - m.withdrawals.filter((w) => w.status === 'paid').reduce((s, w) => s + (w.usd ?? 0), 0);
    const basisOfSlice = m.shares > 0 ? Math.max(0, stillHeld) * (shares / m.shares) : 0;
    const profit = Math.max(0, gross - basisOfSlice);
    const feeUsd = (profit * this.perfFeeBps) / 10_000;
    const id = `w${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
    const rec = { id, shares, usd: gross, feeUsd, payoutUsd: gross - feeUsd, priceAtRequest: price, requestedAt: new Date().toISOString(), status: 'pending', tx: null, paidAt: null };
    m.withdrawals.push(rec);
    this._assert();
    this.save();
    return rec;
  }

  /**
   * Operator approves+settles a pending withdrawal: BURNS shares and records
   * the payout tx. Call AFTER the SOL has actually been sent — the ledger
   * describes the chain, it does not replace it.
   *
   * NAV is reduced by the amount actually PAID OUT, because that cash has left
   * the wallet: without the deduction the books keep money the members no
   * longer own and every remaining member's share price is inflated by the
   * payout. The performance fee (if any) is NOT deducted — it stays in the
   * pool and accrues pro-rata to the remaining shareholders, which is what
   * "fee on profit at payout" means for them.
   *
   * If a live wallet valuation already captured the payout between the send
   * and this call, the next valuation push (setNav) overwrites NAV with the
   * true wallet value, so a transient double-count self-corrects within one
   * poll — the old behaviour (never deducting) drifted permanently instead.
   */
  settleWithdraw(code, requestId, { tx = null, payoutUsd = null } = {}) {
    const m = this.member(code);
    if (!m) throw new Error(`settleWithdraw: unknown member ${code}`);
    const w = m.withdrawals.find((x) => x.id === requestId);
    if (!w) throw new Error(`settleWithdraw: no request ${requestId}`);
    if (w.status !== 'pending') throw new Error(`settleWithdraw: request already ${w.status}`);
    if (!(w.shares > 0) || w.shares > m.shares + EPS) throw new Error('settleWithdraw: shares out of range');

    m.shares -= w.shares;
    this.data.totalShares -= w.shares;
    if (this.data.totalShares < EPS) this.data.totalShares = 0;
    w.status = 'paid';
    w.tx = tx;
    w.paidAt = new Date().toISOString();
    if (payoutUsd != null) w.payoutUsd = Number(payoutUsd);
    const paid = Number(w.payoutUsd);
    if (Number.isFinite(paid) && paid > 0) {
      this.data.navUsd = Math.max(0, this.data.navUsd - paid);
      this.data.navAt = new Date().toISOString();
      this.data.navAdjustedAt = this.data.navAt;
      this.data.navAdjustedFor = w.id;
    }
    this._assert();
    this.save();
    return w;
  }

  /** Operator rejects a pending request; shares untouched (request re-openable). */
  rejectWithdraw(code, requestId, reason = '') {
    const m = this.member(code);
    const w = m?.withdrawals.find((x) => x.id === requestId);
    if (!w) throw new Error(`rejectWithdraw: no request ${requestId}`);
    w.status = 'rejected';
    w.reason = String(reason).slice(0, 200);
    w.rejectedAt = new Date().toISOString();
    this.save();
    return w;
  }

  /* ----------------------------- detection ------------------------------- */

  hasSig(signature) {
    return this.data.seenSigs.includes(String(signature));
  }

  rememberSig(signature) {
    this.data.seenSigs.push(String(signature));
    if (this.data.seenSigs.length > 500) this.data.seenSigs.splice(0, this.data.seenSigs.length - 500);
  }

  /* ------------------------------ reporting ------------------------------ */

  /** Everything the dashboard/API needs to render the pool. */
  summary() {
    const price = this.sharePrice();
    return {
      navUsd: this.data.navUsd,
      navAt: this.data.navAt,
      // The pool's profit — the bot's realized P&L, assigned trade by trade.
      profitUsd: Number(this.data.profitUsd) || 0,
      capitalNetUsd: this.capitalNetUsd(),
      totalShares: this.data.totalShares,
      sharePrice: price,
      lockDays: this.lockDays,
      perfFeeBps: this.perfFeeBps,
      minDepositSol: this.minDepositSol,
      members: this.data.members.map((m) => ({
        code: m.code,
        label: m.label,
        createdAt: m.createdAt,
        shares: m.shares,
        equityUsd: m.shares * price,
        deposits: m.deposits.length,
        pendingWithdraw: m.withdrawals.find((w) => w.status === 'pending') ?? null,
        withdrawals: m.withdrawals.length,
        canWithdrawAt: m.deposits.length
          ? m.deposits.reduce((a, d) => (Date.parse(d.lockedUntil) > Date.parse(a) ? d.lockedUntil : a), m.deposits[0].lockedUntil)
          : null,
        history: { deposits: m.deposits, withdrawals: m.withdrawals },
      })),
      pendingDeposits: this._pending ?? [],
      pnl: (this.data.pnl ?? []).slice(-50),
    };
  }

  /**
   * One member's own position — the read-only view behind GET /pool/member
   * (the member.html page). Returns null for an unknown code so the caller
   * answers 404 without leaking whether a similar code exists.
   *
   * The lock is ALL-OR-NOTHING, exactly like requestWithdraw() enforces it:
   * a member can withdraw once EVERY deposit has unlocked (the conservative
   * reading of the 25-day rule), so `withdrawableShares` is shares when
   * unlocked and 0 while anything is still locked.
   */
  memberView(code) {
    const m = this.member(code);
    if (!m) return null;
    const now = Date.now();
    const price = this.sharePrice();
    // Cost basis: what went in, minus what has already been paid out.
    const depositedUsd = m.deposits.reduce((s, d) => s + (d.usd ?? 0), 0)
      - m.withdrawals.filter((w) => w.status === 'paid').reduce((s, w) => s + (w.usd ?? 0), 0);
    const canWithdrawAt = m.deposits.length
      ? m.deposits.reduce((a, d) => (Date.parse(d.lockedUntil) > Date.parse(a) ? d.lockedUntil : a), m.deposits[0].lockedUntil)
      : null;
    const unlocked = !canWithdrawAt || now >= Date.parse(canWithdrawAt);
    const withdrawableShares = unlocked ? m.shares : 0;
    const fmtW = (w) => ({
      id: w.id, shares: w.shares, usd: w.usd, feeUsd: w.feeUsd ?? 0,
      payoutUsd: w.payoutUsd ?? w.usd, requestedAt: w.requestedAt,
      status: w.status, tx: w.tx ?? null, paidAt: w.paidAt ?? null,
    });
    const pending = m.withdrawals.find((w) => w.status === 'pending') ?? null;
    return {
      code: m.code,
      label: m.label,
      createdAt: m.createdAt,
      shares: m.shares,
      sharePrice: price,
      equityUsd: m.shares * price,
      depositedUsd,
      withdrawableShares,
      withdrawableUsd: withdrawableShares * price,
      lockedShares: Math.max(0, m.shares - withdrawableShares),
      canWithdrawAt,
      deposits: m.deposits.map((d) => ({
        at: d.at, sol: d.sol, usd: d.usd, shares: d.shares, priceAtMint: d.priceAtMint,
        lockedUntil: d.lockedUntil, unlocked: now >= Date.parse(d.lockedUntil), signature: d.signature,
      })),
      withdrawals: m.withdrawals.map(fmtW),
      pendingWithdrawal: pending ? fmtW(pending) : null,
      pool: {
        navUsd: this.data.navUsd,
        navAt: this.data.navAt,
        profitUsd: Number(this.data.profitUsd) || 0,
        totalShares: this.data.totalShares,
        sharePrice: price,
        lockDays: this.lockDays,
        minDepositSol: this.minDepositSol,
        perfFeeBps: this.perfFeeBps,
      },
    };
  }

  /**
   * Operator operations view (GET /api/pool/operations): the queues an
   * operator works through — parked deposits, pending withdrawal requests,
   * latest credits — plus the totals they are checked against. This method
   * did not exist while the endpoint did, so the route answered 500 on every
   * call.
   */
  operationsView() {
    const price = this.sharePrice();
    const pendingWithdrawals = [];
    for (const m of this.data.members) {
      for (const w of m.withdrawals) {
        if (w.status !== 'pending') continue;
        pendingWithdrawals.push({
          code: m.code, label: m.label, id: w.id, shares: w.shares, usd: w.usd,
          feeUsd: w.feeUsd ?? 0, payoutUsd: w.payoutUsd ?? w.usd, requestedAt: w.requestedAt,
        });
      }
    }
    const recent = this.data.members
      .flatMap((m) => m.deposits.map((d) => ({
        code: m.code, at: d.at, sol: d.sol, usd: d.usd, shares: d.shares, signature: d.signature,
      })))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 20);
    return {
      at: new Date().toISOString(),
      navUsd: this.data.navUsd,
      navAt: this.data.navAt,
      profitUsd: Number(this.data.profitUsd) || 0,
      totalShares: this.data.totalShares,
      sharePrice: price,
      members: this.data.members.length,
      pendingDeposits: this._pending ?? [],
      pendingWithdrawals,
      recentDeposits: recent,
    };
  }

  /**
   * Reconciliation — the answer to "does the ledger's profit match the bot's
   * profit?" One view, computed from raw bookkeeping (never from derived
   * fields), that an operator or a test can assert against:
   *
   *   retainedPnlUsd = navUsd − (Σdeposits − Σpayouts)
   *
   * i.e. what the pool has gained or lost BEYOND capital that went in and cash
   * that went out. Because the NAV is a book, this IS the assigned profit —
   * `profitUsd` — and the bot's own figure (`assignedUsd`) is booked into the
   * same ledger, so `driftUsd` is 0 unless something wrote to the books
   * behind the ledger's back.
   *
   * @param {object} [o] { realizedUsd?: number|null, assignedUsd?: number|null }
   */
  reconcile({ realizedUsd = null, assignedUsd = null } = {}) {
    const price = this.sharePrice();
    let depositsUsd = 0;
    let payoutsUsd = 0;
    let feesUsd = 0;
    let deposits = 0;
    let paid = 0;
    let pendingCount = 0;
    for (const m of this.data.members) {
      for (const d of m.deposits) { depositsUsd += Number(d.usd) || 0; deposits++; }
      for (const w of m.withdrawals) {
        if (w.status === 'paid') {
          payoutsUsd += Number(w.payoutUsd ?? w.usd) || 0;
          feesUsd += Number(w.feeUsd) || 0;
          paid++;
        } else if (w.status === 'pending') pendingCount++;
      }
    }
    const capitalNet = depositsUsd - payoutsUsd;
    const retained = this.data.navUsd - capitalNet;
    const memberValue = this.data.members.reduce((s, m) => s + m.shares * price, 0);
    const realized = Number.isFinite(Number(realizedUsd)) ? Number(realizedUsd) : null;
    const assigned = Number.isFinite(Number(assignedUsd)) ? Number(assignedUsd) : null;
    const profit = Number(this.data.profitUsd) || 0;
    return {
      at: new Date().toISOString(),
      navUsd: this.data.navUsd,
      navAt: this.data.navAt,
      navAdjustedAt: this.data.navAdjustedAt ?? null,
      navAdjustedFor: this.data.navAdjustedFor ?? null,
      totalShares: this.data.totalShares,
      sharePrice: price,
      depositsUsd,
      deposits,
      payoutsUsd,
      feesUsd,
      paidRequests: paid,
      pendingRequests: pendingCount,
      capitalNetUsd: capitalNet,
      // The pool's booked profit (trading P&L + operator adjustments).
      profitUsd: profit,
      // Same number, derived from the NAV — the two must agree.
      retainedPnlUsd: retained,
      memberValueUsd: memberValue,
      // invariant 3 as a readable number: <= 0 means nobody owns more than NAV.
      memberOverNavUsd: memberValue - this.data.navUsd,
      // What the BOT says it assigned to the pool, and the difference. Zero by
      // construction — that is the point of the book.
      assignedUsd: assigned,
      driftUsd: assigned === null ? null : assigned - profit,
      // The bot's global realized figure (it may include trading that happened
      // before the pool existed, which was never assigned to anybody).
      realizedUsd: realized,
      unassignedUsd: realized === null || assigned === null ? null : realized - assigned,
      ok: memberValue <= this.data.navUsd + Math.max(EPS, this.data.navUsd * 1e-9),
    };
  }

  /** Capital in minus capital out — the member money the pool is holding. */
  capitalNetUsd() {
    let deposits = 0;
    let payouts = 0;
    for (const m of this.data.members ?? []) {
      for (const d of m.deposits ?? []) deposits += Number(d.usd) || 0;
      for (const w of m.withdrawals ?? []) {
        if (w.status === 'paid') payouts += Number(w.payoutUsd ?? w.usd) || 0;
      }
    }
    return deposits - payouts;
  }

  /** Invariants — cheap, run on every mutation, throw on violation. */
  _assert() {
    const d = this.data;
    if (!(d.navUsd >= 0)) throw new Error('pool invariant: negative NAV');
    if (!(d.totalShares >= -EPS)) throw new Error('pool invariant: negative totalShares');
    if (d.totalShares < EPS) d.totalShares = 0;
    let sum = 0;
    for (const m of d.members) {
      if (!(m.shares >= -EPS)) throw new Error(`pool invariant: member ${m.code} has negative shares`);
      if (m.shares < EPS) m.shares = 0;
      sum += m.shares * this.sharePrice();
    }
    const tol = Math.max(EPS, d.navUsd * 1e-9);
    if (sum > d.navUsd + tol) {
      throw new Error(`pool invariant: members own $${sum.toFixed(2)} > NAV $${d.navUsd.toFixed(2)}`);
    }
    // The books balance: NAV is capital + assigned profit, always. This is the
    // check that makes "the bot's profit" and "the pool's profit" the same
    // number — a violation here means a path mutated NAV without booking the
    // matching profit event.
    const expected = this.capitalNetUsd() + (Number(d.profitUsd) || 0);
    if (Math.abs(expected - (Number(d.navUsd) || 0)) > 0.01) {
      throw new Error(`pool invariant: NAV $${Number(d.navUsd).toFixed(2)} != capital $${this.capitalNetUsd().toFixed(2)} + profit $${Number(d.profitUsd || 0).toFixed(2)}`);
    }
  }
}

/**
 * Walk `getSignaturesForAddress` output and return candidate deposits.
 * Pure function (fixture-testable): takes the raw RPC rows, the ledger's
 * cursor, and returns { rows, cursor } where each row is
 *   { signature, lamports, memo, blockTime, confirmationStatus }
 * - errored transactions are skipped
 * - already-credited signatures are skipped (by caller via hasSig)
 * - `incoming` = pool wallet lamport delta > 0 (sum of account deltas)
 */
export function parseIncoming(rows, { poolAddress = '', minLamports = 0 } = {}) {
  const out = [];
  for (const r of rows ?? []) {
    if (!r?.signature || r.err) continue;
    const keys = r.transaction?.message?.accountKeys ?? [];
    const pre = r.meta?.preBalances ?? [];
    const post = r.meta?.postBalances ?? [];
    const poolIdx = keys.findIndex((k) => k === poolAddress || k?.pubkey === poolAddress);
    if (poolIdx < 0 || pre[poolIdx] == null || post[poolIdx] == null) continue;
    const delta = post[poolIdx] - pre[poolIdx];
    if (delta <= minLamports) continue;
    // Memo: jsonParsed renders the memo program's string as `parsed`.
    const memoIx = (r.transaction.message.instructions ?? []).find(
      (ix) => ix.parsed != null && typeof ix.parsed === 'string' && (ix.programId === 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr' || ix.program === 'spl-memo'),
    );
    out.push({
      signature: r.signature,
      lamports: delta,
      memo: typeof memoIx?.parsed === 'string' ? memoIx.parsed.trim() : null,
      blockTime: r.blockTime ?? null,
      confirmationStatus: r.confirmationStatus ?? 'confirmed',
    });
  }
  return out;
}
