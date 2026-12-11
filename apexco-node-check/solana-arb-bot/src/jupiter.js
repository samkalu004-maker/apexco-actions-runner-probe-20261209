import { RateLimiter } from './utils.js';

/**
 * Jupiter client. Legacy V1 scanner methods remain for existing bot paths;
 * the agent route/simulation pipeline uses current Swap API V2 /build.
 * V2 keyless requests go to api.jup.ag and are paced below the free-tier limit.
 *
 * Endpoints used:
 *  GET  /price/v3?ids=<mint>                     -> mid prices per mint
 *  GET  /swap/v1/quote?inputMint&outputMint&amount&slippageBps&dexes... -> best route for ONE venue
 *  POST /swap/v1/swap                            -> serialized swap transaction
 */
export class JupiterClient {
  constructor({ apiKey = '', maxPerMinute = 30, fetchImpl = null, noRouteTtlMs = 600_000 } = {}) {
    this.apiKey = apiKey;
    this.host = apiKey ? 'https://api.jup.ag' : 'https://lite-api.jup.ag';
    // Keyless fallback host: the keyed host answers 429 ("[API Gateway] Too
    // many requests") in bursts, and the code comment above has always claimed
    // this fallback exists. It did not — the host was fixed at construction.
    this.fallbackHost = apiKey ? 'https://lite-api.jup.ag' : null;
    this.limiter = new RateLimiter(maxPerMinute);
    this.scanCount = 0;
    this.lastError = null;
    // request path -> when it last answered NO_ROUTES_FOUND. A pinned venue
    // with no direct pool NEVER starts working, so re-asking it every sweep
    // only spends the rate limit that the working combos need.
    this.noRouteTtlMs = noRouteTtlMs;
    this.noRoute = new Map();
    this.rateLimitedUntil = 0; // pacing pause taken from the 429 headers
    this.rateLimitHits = 0;
    this.fallbacks = 0;
    this.okStreak = 0; // clean answers since the last 429 (drives speedUp)
    // Injectable so tests can exercise response handling without patching the
    // global fetch (which races with every other network-stubbing test).
    this.fetchImpl = fetchImpl ?? ((...args) => fetch(...args));
  }

  headers() {
    return this.apiKey ? { 'x-api-key': this.apiKey } : {};
  }

  async get(path, attempt = 0) {
    // A combo known to have no direct pool is not re-asked for a while: that
    // alone removed most of the request pressure that pushed the keyed host
    // into 429s (and a 429 storm is what left the board showing nothing but
    // minutes-old, negative rows).
    const dead = this.noRoute.get(path);
    if (dead && Date.now() - dead < this.noRouteTtlMs) return null;
    // While rate limited, hold the next request until the window the server
    // told us about (bounded, so a bad header can never wedge the scanner).
    if (this.rateLimitedUntil > Date.now()) {
      await new Promise((r) => setTimeout(r, Math.min(this.rateLimitedUntil - Date.now(), 5_000)));
    }
    await this.limiter.acquire();
    const res = await this.fetchImpl(`${this.host}${path}`, { headers: this.headers(), signal: AbortSignal.timeout(15_000) });
    this.scanCount++;
    if (res.status === 429) {
      this.rateLimitHits++;
      this.okStreak = 0;
      // Pace down: the configured rate is a target, not a granted quota.
      this.limiter.slowDown();
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const wait = Number.isFinite(reset) && reset > 0
        ? Math.min(Math.max(reset - Date.now(), 250), 5_000)
        : Math.min(1_000 * 2 ** attempt, 5_000);
      this.rateLimitedUntil = Date.now() + wait;
      if (attempt >= 2) {
        this.lastError = `429 rate limited (${this.rateLimitHits} hits) — burst quota exhausted`;
        throw new Error(`Jupiter ${path} -> ${this.lastError}`);
      }
      await new Promise((r) => setTimeout(r, wait));
      return this.get(path, attempt + 1);
    }
    if (!res.ok) {
      const text = await res.text();
      // "No routes found" is a NORMAL answer for a scanner that pins one venue
      // at a time (that venue simply has no direct pool for this pair) — not a
      // failure. Remember it (per exact request) and move on.
      if (res.status === 400 && /NO_ROUTES_FOUND|No routes found/i.test(text)) {
        // A definite answer, not a failure: it counts as a clean exchange.
        this.noRoute.set(path, Date.now());
        if (++this.okStreak % 10 === 0) this.limiter.speedUp();
        return null;
      }
      // 5xx / gateway hiccups: one retry on the keyless host, which has its
      // own budget, before calling the combo failed.
      if (this.fallbackHost && attempt < 2 && (res.status === 429 || res.status >= 500)) {
        this.fallbacks++;
        const res2 = await this.fetchImpl(`${this.fallbackHost}${path}`, { headers: {}, signal: AbortSignal.timeout(15_000) });
        this.scanCount++;
        if (res2.ok) return res2.json();
        const t2 = await res2.text();
        if (res2.status === 400 && /NO_ROUTES_FOUND|No routes found/i.test(t2)) { this.noRoute.set(path, Date.now()); return null; }
        this.lastError = `keyed ${res.status} / keyless ${res2.status} ${t2.slice(0, 140)}`;
        throw new Error(`Jupiter ${path} -> ${this.lastError}`);
      }
      this.lastError = `${res.status} ${text.slice(0, 200)}`;
      throw new Error(`Jupiter ${path} -> ${this.lastError}`);
    }
    // A live answer proves the combo is routable again, and a run of clean
    // answers lets the pacing creep back toward the configured rate.
    if (dead) this.noRoute.delete(path);
    if (++this.okStreak % 10 === 0) this.limiter.speedUp();
    return res.json();
  }

  async post(path, body) {
    await this.limiter.acquire();
    const res = await this.fetchImpl(`${this.host}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    this.scanCount++;
    if (!res.ok) {
      const text = await res.text();
      this.lastError = `${res.status} ${text.slice(0, 200)}`;
      throw new Error(`Jupiter POST ${path} -> ${this.lastError}`);
    }
    return res.json();
  }

  /** Mid price of one mint in USD (Price API v3). Returns null when unknown. */
  async price(mint) {
    const j = await this.get(`/price/v3?ids=${mint}`);
    const p = j?.[mint]?.usdPrice ?? j?.[mint]?.price ?? null;
    return p === null ? null : Number(p);
  }

  /** Prices for several mints in one call. */
  async prices(mints) {
    const j = await this.get(`/price/v3?ids=${mints.join(',')}`);
    const out = {};
    for (const m of mints) {
      const p = j?.[m]?.usdPrice ?? j?.[m]?.price ?? null;
      out[m] = p === null ? null : Number(p);
    }
    return out;
  }

  /**
   * Quote routed through ONLY the given DEX label(s) (Jupiter `dexes` param).
   * amount is raw integer units of inputMint.
   */
  async quote({ inputMint, outputMint, amount, slippageBps = 50, dexes = null, onlyDirectRoutes = true }) {
    const q = new URLSearchParams({
      inputMint, outputMint, amount: String(amount),
      slippageBps: String(slippageBps),
      onlyDirectRoutes: String(onlyDirectRoutes),
      restrictIntermediateTokens: 'true',
    });
    if (dexes && dexes.length) q.set('dexes', dexes.join(','));
    const j = await this.get(`/swap/v1/quote?${q.toString()}`);
    if (!j || !j.outAmount || j.error) return null;
    return j;
  }

  /** Jupiter Swap API V2 /build: quote plus raw instructions in one request. */
  async build({ inputMint, outputMint, amount, taker, slippageBps = 50, wrapAndUnwrapSol = false, maxAccounts = 64, maxBytes = 600 }) {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: String(amount),
      taker,
      slippageBps: String(slippageBps),
      transactionVersion: "0",
      wrapAndUnwrapSol: String(wrapAndUnwrapSol),
      maxAccounts: String(maxAccounts),
      maxBytes: String(maxBytes),
      computeUnitPricePercentile: "medium",
    });
    await this.limiter.acquire();
    const response = await this.fetchImpl("https://api.jup.ag/swap/v2/build?" + params.toString(), {
      headers: this.headers(),
      signal: AbortSignal.timeout(20_000),
    });
    this.scanCount++;
    if (!response.ok) {
      const body = await response.text();
      this.lastError = response.status + " " + body.slice(0, 200);
      throw new Error("Jupiter Swap V2 /build -> " + this.lastError);
    }
    const build = await response.json();
    if (build?.error || !build?.swapInstruction) {
      throw new Error("Jupiter Swap V2 /build returned no usable route: " + String(build?.error || "missing swapInstruction"));
    }
    return build;
  }

  /** Build raw instructions for an unsigned swap; never signs or submits. */
  async swapInstructions({ quote, userPublicKey, wrapAndUnwrapSol = false }) {
    return this.post("/swap/v1/swap-instructions", {
      quoteResponse: quote,
      userPublicKey,
      wrapAndUnwrapSol,
      useSharedAccounts: true,
      asLegacyTransaction: false,
    });
  }

  /**
   * Quote on venue A and on venue B, and report the spread after a fixed
   * per-leg fee estimate. A positive `netBps` means buying on `buyDexes` and
   * selling on `sellDexes` (same direction) nets that many basis points.
   */
  async quotePairSpread({ inputMint, outputMint, rawAmount, slippageBps, buyDexes, sellDexes }) {
    const qA = await this.quote({ inputMint, outputMint, amount: rawAmount, slippageBps, dexes: buyDexes });
    if (!qA) return null;
    const qB = await this.quote({
      inputMint: outputMint, outputMint: inputMint,
      amount: qA.outAmount, slippageBps,
      dexes: sellDexes,
    });
    if (!qB) return null;
    return { legA: qA, legB: qB };
  }

  /**
   * Build a serialized swap transaction from a quote.
   * NOTE: dynamicComputeUnitLimit is intentionally NOT set — with it enabled,
   * builds for Meteora DLMM routes fail Jupiter-side simulation (0x1789).
   * The priority-fee estimator (priorityLevelWithMaxLamports) works fine.
   *
   * `jitoTipLamports` (optional) embeds a Jito tip transfer into the
   * transaction — required for transactions submitted via Jito bundles
   * (verified live: accepted by the build API, lands as a plain transfer
   * instruction to a tip account).
   */
  async buildSwapTransaction({ quote, userPublicKey, maxPriorityFeeLamports = 1_000_000, jitoTipLamports = 0 }) {
    return this.post('/swap/v1/swap', {
      quoteResponse: quote,
      userPublicKey,
      wrapAndUnwrapSol: true,
      ...(jitoTipLamports > 0 ? { jitoTipLamports } : {}),
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: { maxLamports: maxPriorityFeeLamports, priorityLevel: 'veryHigh' },
      },
    });
  }
}
