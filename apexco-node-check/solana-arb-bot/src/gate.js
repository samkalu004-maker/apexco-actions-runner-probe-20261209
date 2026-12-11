/**
 * Gate.io API v4 signed read-only client.
 * Signs the exact method/path/query/body/timestamp tuple with HMAC-SHA512.
 * This client intentionally exposes no order, transfer or withdrawal methods.
 */
import crypto from 'node:crypto';

const API_HOST = 'https://api.gateio.ws';
const API_PREFIX = '/api/v4';

export class GateClient {
  constructor({ apiKey, apiSecret, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
    this.apiKey = String(apiKey || '').trim();
    this.apiSecret = String(apiSecret || '').trim();
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    if (!this.apiKey || !this.apiSecret) throw new Error('Gate.io API credentials are missing');
  }

  signature(method, path, query = '', body = '', timestamp = String(Math.floor(Date.now() / 1000))) {
    const bodyHash = crypto.createHash('sha512').update(body).digest('hex');
    const payload = [method.toUpperCase(), path, query, bodyHash, timestamp].join('\n');
    const sign = crypto.createHmac('sha512', this.apiSecret).update(payload).digest('hex');
    return { timestamp, sign };
  }

  async request(path, { method = 'GET', query = '' } = {}) {
    const fullPath = API_PREFIX + path;
    const { timestamp, sign } = this.signature(method, fullPath, query);
    const url = API_HOST + fullPath + (query ? '?' + query : '');
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        KEY: this.apiKey,
        Timestamp: timestamp,
        SIGN: sign,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      let detail = '';
      try {
        const parsed = JSON.parse(text);
        detail = parsed.label || parsed.message || parsed.detail || '';
      } catch { detail = ''; }
      throw new Error('Gate.io signed read failed: HTTP ' + response.status + (detail ? ' (' + String(detail).slice(0, 120) + ')' : ''));
    }
    try { return text ? JSON.parse(text) : null; }
    catch { throw new Error('Gate.io returned invalid JSON for a signed read'); }
  }

  async keyCheck() {
    // GET /spot/accounts requires read-only spot-account permission.
    // Deliberately discard balances and currency details.
    const accounts = await this.request('/spot/accounts');
    if (!Array.isArray(accounts)) throw new Error('Gate.io spot account response had an unexpected shape');
    return {
      accountType: 'spot',
      canTrade: null,
      accountReadVerified: true,
      accountCount: accounts.length,
      withdrawalPermissionEnabled: null,
      transferPermissionEnabled: null,
      ipWhitelistConfigured: null,
    };
  }
}
