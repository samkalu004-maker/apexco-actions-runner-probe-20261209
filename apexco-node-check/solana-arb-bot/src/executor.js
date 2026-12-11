import { Connection } from './stubs.js';
import { SOL_MINT } from './utils.js';
import { JitoClient } from './jito.js';
import bs58 from './bs58.js';
import { assertLiveExecutionEnabled } from './live-execution-lock.js';

/** Base58-encode bytes (bs58.js exports {encode, decode} default object). */
function bs58encode(bytes) { return bs58.encode(bytes); }

/**
 * Signs & sends Jupiter swap transactions to Solana mainnet.
 *
 * Zero-dependency signing path: Jupiter's /swap endpoint returns a fully
 * assembled, serialized transaction with our wallet as the sole signer.
 * The wire layout is [compact-u16 sig count][64-byte signatures][message],
 * and the message bytes are exactly what Ed25519 signs.
 *
 * executeLeg is single-swap (used twice for a two-leg round trip). Keeping
 * them separate lets the bot recover if leg 1 landed but leg 2 failed.
 */
export class Executor {
  constructor({ config }) {
    this.config = config;
    this.keypair = config.keypair;
    if (!this.keypair) throw new Error('SOLANA_PRIVATE_KEY missing — cannot execute trades (scanning still works).');
    this.connection = null;
    // Atomic execution (Jito bundles): both legs land in the same slot or
    // neither does — the half-done-position failure mode disappears.
    this.jitoEnabled = config.jitoEnabled !== false; // default ON
    this.jitoTipLamports = config.jitoTipLamports ?? 1_000; // 0.000001 SOL
    this.jitoTipMultiplier = config.jitoTipMultiplier ?? 2; // tip floor x2
    this.jito = new JitoClient({ region: config.jitoRegion || 'amsterdam.mainnet.block-engine.jito.wtf' });
    this.lastMode = null; // 'bundle' | 'sequential' — what the last arb actually used
  }

  async init() {
    this.connection = new Connection(this.config.rpcUrl);
    return this;
  }

  /** Mainnet preflight: run the real transaction through simulateTransaction
   *  before signing. This is NOT a dry-run mode — the same bytes are signed and
   *  sent right after when the simulation passes. Returns { ok, logs, error }. */
  async simulate(swapResponse) {
    const sim = await this.connection.simulateTransaction(swapResponse.swapTransaction);
    return { ok: !sim.value.err, logs: sim.value.logs ?? [], error: sim.value.err };
  }

  /**
   * Execute ONE swap leg: build via Jupiter (which simulates internally),
   * simulate again locally, sign, send, confirm.
   * Throws on any failure BEFORE money moves (build/sim failures are free).
   */
  async executeLeg(leg, legNum, onEvent = () => {}) {
    assertLiveExecutionEnabled(process.env, 'Solana swap leg');
    const userPublicKey = this.keypair.publicKey.toBase58();

    // Pre-flight 1: gas money.
    const balLamports = await this.connection.getBalance(userPublicKey);
    // Gas + tips: a hard per-leg reserve in lamports (0.02 SOL). This is NOT a
    // trade size — it is the cost of sending a transaction and is paid from the
    // wallet balance, never from the sized trade. The CEX trade volume is the
    // fixed $5 (`CEX_TRADE_SIZE_USD`); this reserve is what keeps the wallets
    // able to pay for the legs to happen at that size.
    const minLamports = 20_000_000; // 0.02 SOL gas + tips reserve
    if (balLamports < minLamports) {
      const msg = `Insufficient balance: ${balLamports / 1e9} SOL in ${userPublicKey} (need ≥ ${minLamports / 1e9} SOL for gas + tips).`;
      onEvent({ stage: 'balance-check-failed', error: msg });
      throw new Error(msg);
    }

    // Pre-flight 2: the wallet can only SELL what it HOLDS. This check saves
    // real fees: a doomed swap still lands on-chain and pays for itself.
    if (leg.inputMint === SOL_MINT) {
      if (balLamports < BigInt(leg.inAmount) + 10_000_000n) {
        const msg = `Not enough SOL: have ${balLamports / 1e9}, need ${(Number(leg.inAmount) + 1e7) / 1e9} for this swap + fees.`;
        onEvent({ stage: 'holdings-check-failed', error: msg });
        throw new Error(msg);
      }
    } else {
      const accounts = await this.connection.getTokenAccountsByOwner(userPublicKey, leg.inputMint);
      const held = accounts.reduce((sum, a) => sum + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount ?? 0), 0n);
      if (held < BigInt(leg.inAmount)) {
        const msg = `Wallet does not hold enough of ${leg.inputMint.slice(0, 6)}… (have ${held}, need ${leg.inAmount}). Routes must start from an asset the wallet holds.`;
        onEvent({ stage: 'holdings-check-failed', error: msg });
        throw new Error(msg);
      }
    }

    onEvent({ stage: `build-leg-${legNum}` });
    const swapResponse = await this.config.jupiter.buildSwapTransaction({
      quote: leg,
      userPublicKey,
      maxPriorityFeeLamports: this.config.maxPriorityFeeLamports,
    });
    if (swapResponse?.simulationError) {
      const e = swapResponse.simulationError;
      const msg = typeof e === 'string' ? e : JSON.stringify(e);
      onEvent({ stage: 'jup-sim-fail', leg: legNum, error: msg });
      throw new Error(`Leg ${legNum} failed Jupiter-side simulation: ${msg}`);
    }

    // Re-simulate against the current RPC state immediately before signing.
    // Jupiter's build-time simulation can go stale while the quote/build is in
    // flight; fail before paying fees if the route no longer executes.
    onEvent({ stage: `local-sim-leg-${legNum}` });
    const sim = await this.simulate(swapResponse);
    if (!sim.ok) {
      const msg = `Leg ${legNum} failed local simulation: ${JSON.stringify(sim.error)}`;
      onEvent({ stage: 'local-sim-fail', leg: legNum, error: msg, logs: sim.logs });
      throw new Error(msg);
    }

    onEvent({ stage: `sign-leg-${legNum}` });
    const signedB64 = await this._signSerialized(swapResponse.swapTransaction);

    onEvent({ stage: `send-leg-${legNum}` });
    const sig = await this.connection.sendRawTransaction(signedB64, { skipPreflight: false });
    onEvent({ stage: `sent-leg-${legNum}`, signature: sig });

    await this.connection.confirmTransaction(sig);
    onEvent({ stage: `confirmed-leg-${legNum}`, signature: sig });
    return { signature: sig, leg: legNum };
  }

  /**
   * Execute a two-leg round trip ATOMICALLY (default) with a safe fallback.
   *
   * Atomic path: build both legs from fresh quotes, embed a Jito tip, sign
   * both, and submit them to a Jito block engine as ONE bundle. Either both
   * land in the same slot or the whole bundle is dropped — leg 1 can never
   * execute without leg 2, so no orphaned mid-token position is possible.
   * Build-time leg-2 simulation may legitimately fail while leg 1 is still
   * hypothetical (wallet does not hold the mid token yet); a tx is still
   * returned and is exactly what bundles are for. We only hard-fail when no
   * transaction bytes come back at all.
   *
   * Fallback path (unchanged semantics): sequential legs with per-venue
   * retries; used when bundles are disabled, the block engine is unreachable,
   * or the bundle lands as Failed.
   */
  async executeArb({ legA, legB, onEvent = () => {} }) {
    assertLiveExecutionEnabled(process.env, 'Solana arbitrage');
    // A two-leg arbitrage must remain atomic. Sequential fallback can leave the
    // wallet holding an exposed intermediate asset if leg 2 fails; fail closed
    // instead of converting an arbitrage into an unhedged directional trade.
    if (!this.jitoEnabled) {
      throw new Error('Atomic execution required: Jito bundles are disabled; sequential two-leg fallback is blocked');
    }
    this.maxBundleWaitMs = this.config.jitoMaxWaitMs ?? 25_000;
    try {
      return await this.executeArbAtomic({ legA, legB, onEvent });
    } catch (e) {
      const msg = String(e.message || e);
      // Never restart after a possibly landed first leg, and never downgrade a
      // failed atomic build/submit into two independent swaps.
      if (e.leg1Signature || e.ambiguousBundle || e.atomicSimFailed || /bundle/i.test(msg)) {
        onEvent({ stage: 'atomic-execution-blocked', error: msg.slice(0, 180) });
      }
      throw e;
    }
  }

  async executeArbAtomic({ legA, legB, onEvent = () => {} }) {
    const userPublicKey = this.keypair.publicKey.toBase58();

    // Shared pre-flight (same guards as the sequential path — failing here is free).
    await this._preflight(legA, 1, onEvent);

    // Tip is embedded in BOTH transactions' bytes at build time, so the floor
    // must be known before building (raising it afterwards would do nothing).
    const tipLamports = await this._tipLamports();
    onEvent({ stage: 'atomic-tip', tipLamports });

    onEvent({ stage: 'atomic-build-leg-1' });
    const r1 = await this.config.jupiter.buildSwapTransaction({
      quote: legA, userPublicKey,
      maxPriorityFeeLamports: this.config.maxPriorityFeeLamports,
      jitoTipLamports: tipLamports,
    });
    if (!r1?.swapTransaction) {
      const err = new Error(`Leg 1 build returned no transaction: ${JSON.stringify(r1?.simulationError ?? {}).slice(0, 140)}`);
      err.atomicSimFailed = true;
      throw err;
    }

    onEvent({ stage: 'atomic-build-leg-2' });
    const r2 = await this.config.jupiter.buildSwapTransaction({
      quote: legB, userPublicKey,
      maxPriorityFeeLamports: this.config.maxPriorityFeeLamports,
      jitoTipLamports: tipLamports,
    });
    // Leg 2 is built against a state where leg 1 has not executed yet, so its
    // build-time simulation can fail on the price/holdings check while a valid
    // tx is still returned — that tx is bundle-safe. No bytes at all = retry
    // via the sequential path, which re-quotes against real chain state.
    if (!r2?.swapTransaction) {
      const err = new Error(`Leg 2 build returned no transaction: ${JSON.stringify(r2?.simulationError ?? {}).slice(0, 140)}`);
      err.atomicSimFailed = true;
      throw err;
    }
    if (r2.simulationError) {
      onEvent({ stage: 'atomic-leg-2-sim-expected', detail: 'pre-execution build sim; bundle-safe' });
    }

    onEvent({ stage: 'atomic-sign' });
    const t1 = await this._signSerialized(r1.swapTransaction);
    const t2 = await this._signSerialized(r2.swapTransaction);

    onEvent({ stage: 'bundle-submit', tipLamports });
    let bundleId;
    try {
      bundleId = await this.jito.sendBundle([t1, t2]);
    } catch (e) {
      const err = new Error(`bundle submit failed: ${String(e.message || e).slice(0, 140)}`);
      err.atomicSimFailed = true; // block-engine unreachable -> sequential is safe
      throw err;
    }
    onEvent({ stage: 'bundle-submitted', bundleId: String(bundleId).slice(0, 24) });

    // Bounded polling: a bundle that lands does so within a slot or two, so
    // waiting the old 40s default only delayed the sequential fallback.
    const res = await this.jito.waitBundle(String(bundleId), { maxWaitMs: this.maxBundleWaitMs ?? 25_000 });
    if (res.landed) {
      this.lastMode = 'bundle';
      // getBundleStatuses returns transaction SIGNATURES (base58 strings);
      // tolerate serialized txs just in case the API shape changes.
      const sigs = (res.transactions ?? [])
        .map((t) => (typeof t === 'string' && t.length >= 80 && !/[+/=]/.test(t) ? t : this._extractSignature(t)))
        .filter(Boolean);
      onEvent({ stage: 'bundle-landed', slot: res.slot, signatures: sigs.map((s) => s.slice(0, 16) + '…') });
      return sigs.map((signature, i) => ({ signature, leg: i + 1 }));
    }

    // Bundle dropped: it either Failed on-chain or expired unseen. Jito bundles
    // never touch the public mempool, so a dropped bundle cannot land later —
    // with one caveat: on a TIMEOUT (not a definitive Failed) we cannot be sure
    // the block engine discarded it. Before any sequential retry we therefore
    // wait out the leg-1 blockhash validity: an expired blockhash makes the old
    // tx permanently unexecutable, which makes the retry provably safe.
    const sig1 = this._extractSignature(t1);
    if (res.final) {
      // DEFINITIVE failure: the block engine dropped it without landing, so no
      // value moved and the fallback is safe immediately. (Waiting out the
      // blockhash before this case was pure added latency.)
      const err = new Error(`bundle failed: ${res.reason ?? 'unknown'} — no value moved; retrying sequentially`);
      err.atomicSimFailed = true;
      throw err;
    }
    // Ambiguous (timeout): verify cheaply whether leg 1 actually landed.
    const later = await this._laterStatus(sig1);
    if (later.confirmed && !later.err) {
      onEvent({ stage: 'bundle-ambiguous-leg-1-landed', signature: sig1.slice(0, 16) + '…' });
      const err = new Error('bundle dropped but leg 1 confirmed on-chain — needs leg-2 recovery');
      err.leg1Signature = sig1;
      throw err;
    }
    onEvent({ stage: 'bundle-timeout-awaiting-blockhash-expiry', maxWaitMs: this.maxBundleWaitMs });
    const expired = await this._awaitBlockhashExpiry(r1.lastValidBlockHeight, this.maxBundleWaitMs ?? 25_000);
    if (!expired) {
      const err = new Error('bundle outcome remains ambiguous: blockhash expiry was not confirmed; refusing a potentially duplicate retry');
      err.ambiguousBundle = true;
      throw err;
    }
    // Last cheap safety net before the sequential retry: if leg 1 landed while
    // we waited, the caller must run leg-2 recovery instead of re-buying.
    const late = await this._laterStatus(sig1, 1_500);
    if (late.confirmed && !late.err) {
      onEvent({ stage: 'bundle-ambiguous-leg-1-landed', signature: sig1.slice(0, 16) + '…' });
      const err = new Error('bundle not landed cleanly but leg 1 confirmed on-chain — needs leg-2 recovery');
      err.leg1Signature = sig1;
      throw err;
    }
    const err = new Error('bundle not landed before timeout — blockhash expired; retrying sequentially');
    err.atomicSimFailed = true;
    throw err;
  }

  /**
   * ONE on-chain leg through a Jito bundle: the same tip + all-or-nothing
   * submission the two-leg round trip gets, for the trades that only have ONE
   * on-chain half — the DEX↔CEX basis, where the swap here is followed by a
   * market order on Binance.
   *
   * There the bundle buys more than atomicity: a swap left in the public
   * mempool is the difference between selling what we just bought at the spread
   * we measured and selling it at whatever the book says a minute later. The
   * CEX leg cannot wait for a slow swap, and it cannot be recalled once sent.
   *
   * Failure semantics mirror `executeArbAtomic`, scaled to one leg:
   *  - a DEFINITIVELY dropped bundle never entered the mempool, so the same
   *    signed bytes can go straight out over RPC — no rebuild, no double-spend;
   *  - a TIMED-OUT bundle is ambiguous: check the signature, wait out the
   *    blockhash, and only then rebuild (the expired bytes can never land, so
   *    a fresh build cannot execute the swap twice);
   *  - an unreachable engine or a build with no bytes falls back to the
   *    caller's normal path (`executeLeg`), which re-quotes against real state.
   */
  async executeTippedLeg(leg, legNum, onEvent = () => {}) {
    assertLiveExecutionEnabled(process.env, 'Solana tipped swap leg');
    if (!this.jitoEnabled) return this.executeLeg(leg, legNum, onEvent);
    this.maxBundleWaitMs = this.config.jitoMaxWaitMs ?? 25_000;
    const userPublicKey = this.keypair.publicKey.toBase58();

    // Same free guards as every other path: gas and holdings fail BEFORE a
    // bundle is built, so a doomed swap costs nothing.
    await this._preflight(leg, legNum, onEvent);

    // The tip is embedded in the transaction's bytes at build time, so the
    // floor has to be known before building — raising it later would do nothing.
    const tipLamports = await this._tipLamports();
    onEvent({ stage: `tipped-build-leg-${legNum}`, tipLamports });
    const built = await this.config.jupiter.buildSwapTransaction({
      quote: leg, userPublicKey,
      maxPriorityFeeLamports: this.config.maxPriorityFeeLamports,
      jitoTipLamports: tipLamports,
    });
    if (!built?.swapTransaction) {
      const err = new Error(`Leg ${legNum} build returned no transaction: ${JSON.stringify(built?.simulationError ?? {}).slice(0, 140)}`);
      err.bundleFallback = true;
      throw err;
    }
    if (built.simulationError) {
      throw new Error(`Leg ${legNum} failed Jupiter-side simulation: ${JSON.stringify(built.simulationError).slice(0, 180)}`);
    }
    // This is a standalone swap (unlike leg 2 of an atomic two-tx bundle), so
    // local simulation is meaningful and must pass before signing/submission.
    const sim = await this.simulate(built);
    if (!sim.ok) {
      const err = new Error(`Leg ${legNum} failed local simulation: ${JSON.stringify(sim.error)}`);
      onEvent({ stage: 'local-sim-fail', leg: legNum, error: err.message, logs: sim.logs });
      throw err;
    }

    const signed = await this._signSerialized(built.swapTransaction);
    const sig = this._extractSignature(signed);
    onEvent({ stage: 'bundle-submit', leg: legNum, tipLamports });
    let bundleId;
    try {
      bundleId = await this.jito.sendBundle([signed]);
    } catch (e) {
      onEvent({ stage: 'bundle-unavailable-fallback', leg: legNum, error: String(e.message || e).slice(0, 120) });
      return this._resendRpcOrRebuild(signed, leg, legNum, onEvent, built.lastValidBlockHeight);
    }
    onEvent({ stage: 'bundle-submitted', bundleId: String(bundleId).slice(0, 24) });

    const res = await this.jito.waitBundle(String(bundleId), { maxWaitMs: this.maxBundleWaitMs });
    if (res.landed) {
      this.lastMode = 'bundle';
      const landedSig = (res.transactions ?? []).find((t) => typeof t === 'string' && t.length >= 80 && !/[+/=]/.test(t)) ?? sig;
      onEvent({ stage: 'bundle-landed', slot: res.slot, leg: legNum, signature: landedSig ? `${landedSig.slice(0, 16)}…` : undefined });
      return { signature: landedSig, leg: legNum, mode: 'bundle' };
    }
    if (res.final) {
      // Definitive: the block engine dropped it without landing, so no value
      // moved and the very bytes we hold are safe to send over RPC.
      onEvent({ stage: 'bundle-dropped-resend-rpc', leg: legNum, reason: String(res.reason ?? 'dropped').slice(0, 80) });
      return this._resendRpcOrRebuild(signed, leg, legNum, onEvent);
    }

    // Ambiguous (timeout): the swap may still land. Never re-send before
    // proving it cannot — a second execution would double the position.
    const soon = await this._laterStatus(sig);
    if (soon.confirmed && !soon.err) {
      this.lastMode = 'bundle';
      onEvent({ stage: 'bundle-landed-late', leg: legNum, signature: `${sig.slice(0, 16)}…` });
      return { signature: sig, leg: legNum, mode: 'bundle' };
    }
    onEvent({ stage: 'bundle-timeout-awaiting-blockhash-expiry', leg: legNum, maxWaitMs: this.maxBundleWaitMs });
    const expired = await this._awaitBlockhashExpiry(built.lastValidBlockHeight, this.maxBundleWaitMs);
    if (!expired) {
      const err = new Error('single-leg bundle outcome remains ambiguous: blockhash expiry was not confirmed; refusing a potentially duplicate retry');
      err.ambiguousBundle = true;
      throw err;
    }
    const late = await this._laterStatus(sig, 1_500);
    if (late.confirmed && !late.err) {
      this.lastMode = 'bundle';
      onEvent({ stage: 'bundle-landed-late', leg: legNum, signature: `${sig.slice(0, 16)}…` });
      return { signature: sig, leg: legNum, mode: 'bundle' };
    }
    // The bundled bytes are now permanently unexecutable (blockhash behind us),
    // so a fresh build over RPC cannot execute this swap twice.
    onEvent({ stage: 'bundle-expired-rebuild-rpc', leg: legNum });
    return this.executeLeg(leg, legNum, onEvent);
  }

  /**
   * Re-send already-signed bytes over normal RPC; if the blockhash expired while
   * we waited for a verdict, rebuild through the normal path instead — the old
   * bytes are provably dead by then, so this cannot double-execute.
   */
  async _resendRpcOrRebuild(signedB64, leg, legNum, onEvent, lastValidBlockHeight) {
    // A transport error or confirmation timeout does NOT prove the RPC send
    // failed. The signed transaction may already be in the network. Never
    // rebuild/requote until its signature is checked and its blockhash expires.
    const expectedSignature = this._extractSignature(signedB64);
    let signature;
    try {
      onEvent({ stage: `send-leg-${legNum}-rpc` });
      signature = await this.connection.sendRawTransaction(signedB64, { skipPreflight: true });
      await this.connection.confirmTransaction(signature);
      onEvent({ stage: `confirmed-leg-${legNum}`, signature });
      this.lastMode = 'sequential';
      return { signature, leg: legNum, mode: 'sequential' };
    } catch (e) {
      const observed = await this._laterStatus(signature || expectedSignature, 1_000);
      if (observed.confirmed && !observed.err) {
        const landed = signature || expectedSignature;
        onEvent({ stage: `confirmed-leg-${legNum}`, signature: landed });
        this.lastMode = 'sequential';
        return { signature: landed, leg: legNum, mode: 'sequential' };
      }
      if (observed.err) {
        throw new Error(`RPC resend transaction failed on-chain: ${JSON.stringify(observed.err)}`);
      }
      const expired = await this._awaitBlockhashExpiry(lastValidBlockHeight, this.maxBundleWaitMs ?? 25_000);
      if (!expired) {
        const err = new Error(`RPC resend outcome is ambiguous for leg ${legNum}; refusing to rebuild or retry: ${String(e.message || e).slice(0, 120)}`);
        err.ambiguousBundle = true;
        throw err;
      }
      // The original bytes can no longer execute. Only now is a fresh build safe.
      onEvent({ stage: `rpc-resend-expired-rebuild-leg-${legNum}` });
      return this.executeLeg(leg, legNum, onEvent);
    }
  }

  /** Wait until the given blockhash validity height is behind us (best effort). */
  async _awaitBlockhashExpiry(lastValidBlockHeight, maxWaitMs = 100_000) {
    // Never interpret a timeout as proof of expiry. A retry is safe only after
    // the chain reports a block height beyond the transaction's last-valid
    // height; otherwise the original signed bytes may still land.
    if (!Number.isFinite(lastValidBlockHeight)) return false;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        const h = await this.connection.getBlockHeight();
        if (Number(h) > lastValidBlockHeight) return true;
      } catch { /* keep polling until the bounded deadline */ }
      await new Promise((r) => setTimeout(r, 2_000));
    }
    return false;
  }

  /** Sequential two-leg execution (the pre-atomic path, kept as fallback). */
  async _sequentialArb({ legA, legB, onEvent = () => {} }) {
    this.lastMode = 'sequential';
    const results = [];
    results.push(await this.executeLeg(legA, 1, onEvent));
    results.push(await this.executeLeg(legB, 2, onEvent));
    return results;
  }

  /** Pre-flight guards shared by both paths (gas + holdings). Throws for free. */
  async _preflight(leg, legNum, onEvent) {
    const userPublicKey = this.keypair.publicKey.toBase58();
    const balLamports = await this.connection.getBalance(userPublicKey);
    const minLamports = 20_000_000; // 0.02 SOL buffer
    if (balLamports < minLamports) {
      const msg = `Insufficient balance: ${balLamports / 1e9} SOL in ${userPublicKey} (need ≥ ${minLamports / 1e9} SOL for gas + tips).`;
      onEvent({ stage: 'balance-check-failed', error: msg });
      throw new Error(msg);
    }
    if (leg.inputMint === SOL_MINT) {
      if (balLamports < BigInt(leg.inAmount) + 10_000_000n) {
        const msg = `Not enough SOL: have ${balLamports / 1e9}, need ${(Number(leg.inAmount) + 1e7) / 1e9} for this swap + fees.`;
        onEvent({ stage: 'holdings-check-failed', error: msg });
        throw new Error(msg);
      }
    } else {
      const accounts = await this.connection.getTokenAccountsByOwner(userPublicKey, leg.inputMint);
      const held = accounts.reduce((sum, a) => sum + BigInt(a.account.data.parsed?.info?.tokenAmount?.amount ?? 0), 0n);
      if (held < BigInt(leg.inAmount)) {
        const msg = `Wallet does not hold enough of ${leg.inputMint.slice(0, 6)}… (have ${held}, need ${leg.inAmount}). Routes must start from an asset the wallet holds.`;
        onEvent({ stage: 'holdings-check-failed', error: msg });
        throw new Error(msg);
      }
    }
  }

  /** Tip in lamports: configured base, raised to 2x the live floor when known. */
  async _tipLamports() {
    try {
      const floor = await this.jito.tipFloor(); // SOL per 1000 CU (p50 of landed)
      if (Number.isFinite(floor) && floor > 0) {
        return Math.max(this.jitoTipLamports, Math.round(floor * 1000 * this.jitoTipMultiplier));
      }
    } catch { /* best effort — base tip stands */ }
    return this.jitoTipLamports;
  }

  /** First signature (base58) from a serialized tx — for status lookups. */
  _extractSignature(serializedB64) {
    try {
      const raw = Buffer.from(serializedB64, 'base64');
      let off = 0, value = 0, shift = 0;
      for (;;) {
        const b = raw[off++];
        value |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      if (value < 1) return null;
      const sigBytes = raw.subarray(off, off + 64);
      return bs58encode(sigBytes);
    } catch { return null; }
  }

  /** Signature status a few seconds later (bundle outcomes settle slowly). */
  async _laterStatus(signature, delayMs = 5_000) {
    if (!signature) return { confirmed: false, err: null };
    await new Promise((r) => setTimeout(r, delayMs));
    try { return await this.connection.getSignatureStatus(signature); }
    catch { return { confirmed: false, err: null }; }
  }

  /** Sign a base64 serialized single-signer transaction, return base64 signed tx. */
  async _signSerialized(b64) {
    assertLiveExecutionEnabled(process.env, 'Solana transaction signing');
    const raw = Buffer.from(b64, 'base64');
    const parsed = this._parseSingleSignerTx(raw);
    const sigBytes = await this.keypair.sign(parsed.messageBytes);
    const out = Buffer.concat([parsed.prefix, sigBytes, parsed.messageBytes]);
    return out.toString('base64');
  }

  /**
   * Transaction wire layout (legacy AND versioned v0):
   *   [compact-u16 signature count][64-byte signatures][message bytes]
   * The message bytes (which begin with the version byte for v0) are exactly
   * what Ed25519 signs. Jupiter builds these with our wallet as fee payer and
   * sole signer, so slot 0 is ours.
   */
  _parseSingleSignerTx(raw) {
    let off = 0;
    const readShortVec = () => {
      let value = 0, shift = 0;
      for (;;) {
        const b = raw[off++];
        value |= (b & 0x7f) << shift;
        if ((b & 0x80) === 0) break;
        shift += 7;
      }
      return value;
    };
    const sigCount = readShortVec();
    if (sigCount !== 1) {
      throw new Error(`Expected a single-signer transaction (got ${sigCount} signature slots)`);
    }
    const prefix = raw.subarray(0, off); // the compact-u16 count bytes
    const messageBytes = raw.subarray(off + 64);
    return { prefix, messageBytes };
  }
}
