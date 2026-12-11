/**
 * Jito bundle submission — makes the two swap legs ATOMIC.
 *
 * A bundle is a list of already-signed transactions submitted to Jito block
 * engines. Either ALL of them land in the same slot, or NONE do. We submit
 * [leg1, leg2] together: if leg 2 fails on-chain, the whole bundle is dropped
 * and leg 1 never executes — the "half-done position" failure mode disappears.
 *
 * Zero dependencies: sendBundle is plain JSON-RPC over HTTPS to a Jito block
 * engine. The tip is embedded in leg 1 by Jupiter's build API
 * (`jitoTipLamports`, verified supported) — no transaction surgery needed.
 */
export const JITO_TIP_ACCOUNTS = [
  '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
  'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
  'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
  'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
  'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
  'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
  'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
  '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

export class JitoClient {
  constructor({ region = 'amsterdam.mainnet.block-engine.jito.wtf', timeoutMs = 20_000 } = {}) {
    this.url = `https://${region}/api/v1`;
    this.timeoutMs = timeoutMs;
    this.sent = 0;
    this.lastError = null;
  }

  pickTipAccount() {
    return JITO_TIP_ACCOUNTS[Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length)];
  }

  /** Current bundle tip floor (lamports) from Jito's public API; null if unavailable. */
  async tipFloor() {
    try {
      const res = await fetch('https://bundles.jito.wtf/api/v1/bundles/tip_floor', {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const j = await res.json();
      // landed_tips_50th_percentile is per 1000 CU → lamports; we take the raw number
      const p50 = j?.[0]?.landed_tips_50th_percentile;
      return Number.isFinite(p50) ? p50 : null;
    } catch { return null; }
  }

  /**
   * Submit signed, serialized (base64) transactions as one all-or-nothing
   * bundle. Returns the bundle id.
   */
  async sendBundle(base64Txs) {
    const params = [base64Txs, { encoding: 'base64' }];
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sendBundle', params });
    const res = await fetch(`${this.url}/bundles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (j.error) {
      this.lastError = j.error.message ?? JSON.stringify(j.error).slice(0, 160);
      throw new Error(`Jito sendBundle: ${this.lastError}`);
    }
    const bundleId = j.result;
    if (!bundleId) {
      this.lastError = 'no bundle id in response';
      throw new Error('Jito sendBundle: no bundle id returned');
    }
    this.sent++;
    return bundleId;
  }

  /**
   * Poll bundle status. Resolves:
   *   { landed: true,  slot, signature }  — bundle landed (any tx signature)
   *   { landed: false, final: true }      — definitively failed/dropped
   *   never resolves before ~timeout
   */
  async waitBundle(bundleId, { maxWaitMs = 40_000, pollMs = 1_500 } = {}) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
      let j;
      try {
        const res = await fetch(`${this.url}/bundles`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'getBundleStatuses',
            params: [[bundleId]],
          }),
          signal: AbortSignal.timeout(10_000),
        });
        j = await res.json();
      } catch { continue; } // transient — keep polling
      const st = j?.result?.value?.[bundleId];
      if (st) {
        if (st.confirmation_status === 'finalized') {
          return { landed: true, slot: st.slot, transactions: st.transactions ?? [] };
        }
        if (st.confirmation_status === 'confirmed') {
          return { landed: true, slot: st.slot, transactions: st.transactions ?? [] };
        }
        if (st.state === 'Failed') {
          return { landed: false, final: true, reason: st.reason };
        }
      }
    }
    return { landed: false, final: false }; // unknown — treat as not landed
  }
}
