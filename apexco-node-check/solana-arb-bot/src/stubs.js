// Minimal local web3.js-compatible surface so the bot runs with ZERO mandatory npm deps.
// Node >= 18 required (global fetch, WebCrypto).
import { encode as encode58, decode as decode58 } from './bs58.js';

const b2h = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

// ---------- Ed25519 via WebCrypto ----------
export async function ed25519FromSecret(secret64) {
  const seed = secret64.slice(0, 32);
  const pkcs8 = new Uint8Array(48);
  // PKCS#8 wrapper for a raw Ed25519 private key (RFC 8410)
  pkcs8.set([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
  pkcs8.set(seed, 16);
  const priv = await crypto.subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
  return { priv };
}

export async function ed25519Sign(priv, msg) {
  return new Uint8Array(await crypto.subtle.sign('Ed25519', priv, msg));
}

// ---------- web3.js-like classes ----------
const SYSTEM_PROGRAM = '11111111111111111111111111111111';

export class PublicKey {
  constructor(value) {
    if (value instanceof PublicKey) { this.bytes = value.bytes; return; }
    if (typeof value === 'string') {
      if (value === SYSTEM_PROGRAM) { this.bytes = new Uint8Array(32); return; }
      this.bytes = decode58(value);
    } else if (value instanceof Uint8Array || Array.isArray(value)) this.bytes = new Uint8Array(value);
    else throw new Error('Unsupported PublicKey input');
    if (this.bytes.length !== 32) throw new Error(`Invalid pubkey byte length ${this.bytes.length}`);
  }
  toBase58() { return encode58(this.bytes); }
  toString() { return this.toBase58(); }
  equals(o) { return o instanceof PublicKey && b2h(this.bytes) === b2h(o.bytes); }
}

export const LAMPORTS_PER_SOL = 1_000_000_000;

export class Keypair {
  constructor(secretKey) { this._secret = secretKey ? new Uint8Array(secretKey) : null; }
  static fromSecretKey(secretKey) {
    const bytes = secretKey instanceof Uint8Array ? secretKey : new Uint8Array(secretKey);
    if (bytes.length !== 64) throw new Error(`Expected 64-byte secret key, got ${bytes.length}`);
    const kp = new Keypair(bytes);
    kp._pub = new PublicKey(bytes.slice(32, 64));
    return kp;
  }
  /** Proper Solana keypair generation: secret = ed25519 seed (32B) || public key (32B). */
  static async generateAsync() {
    const kp = await crypto.subtle.generateKey('Ed25519', true, ['sign']);
    const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
    const seed = pkcs8.slice(16, 48); // PKCS#8 wraps the 32-byte seed at offset 16
    const secret = new Uint8Array(64);
    secret.set(seed);
    secret.set(pubRaw, 32);
    return Keypair.fromSecretKey(secret);
  }
  get publicKey() {
    if (!this._pub) throw new Error('publicKey not hydrated');
    return this._pub;
  }
  async sign(message) {
    if (!this._edPromise) this._edPromise = ed25519FromSecret(this._secret);
    const { priv } = await this._edPromise;
    return ed25519Sign(priv, message);
  }
}

/** JSON-RPC connection with just the methods the executor needs. */
export class Connection {
  constructor(endpoint) { this.endpoint = endpoint; }
  async rpc(method, params, attempt = 0) {
    let res;
    try {
      res = await fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500));
        return this.rpc(method, params, attempt + 1);
      }
      throw new Error(`RPC ${method} failed after retries: ${e.message}`);
    }
    const j = await res.json();
    if (j.error) throw new Error(`RPC ${method}: ${j.error.message}`);
    return j.result;
  }
  async getBalance(address) {
    const r = await this.rpc('getBalance', [address, { commitment: 'confirmed' }]);
    return r.value;
  }
  async getTokenAccountsByOwner(owner, mint) {
    // The filter map accepts exactly ONE key: the mint (programId is implied).
    // commitment 'confirmed' is essential: a token account created by a just-
    // landed swap is visible at confirmed but NOT yet at finalized, and the
    // recovery path must see it immediately (the 02:49 orphan incident).
    const r = await this.rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return r.value ?? [];
  }
  async getLatestBlockhash() {
    const r = await this.rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
    return { blockhash: r.value.blockhash, lastValidBlockHeight: r.value.lastValidBlockHeight };
  }
  async simulateTransaction(b64) {
    const r = await this.rpc('simulateTransaction', [b64, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true }]);
    return { value: r.value };
  }
  async sendRawTransaction(b64, { skipPreflight = false } = {}) {
    return this.rpc('sendTransaction', [b64, { encoding: 'base64', skipPreflight, maxRetries: 3 }]);
  }
  async confirmTransaction(signature) {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const r = await this.rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
      const st = r.value?.[0];
      if (st) {
        if (st.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
        if (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized') return st;
      }
      await new Promise((r2) => setTimeout(r2, 1500));
    }
    throw new Error('Confirmation timed out (90s)');
  }

  /** Single status lookup, non-polling: { confirmed, err } — used by the atomic executor. */
  async getSignatureStatus(signature) {
    const r = await this.rpc('getSignatureStatuses', [[signature], { searchTransactionHistory: false }]);
    const st = r.value?.[0];
    if (!st) return { confirmed: false, err: null };
    const confirmed = st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized';
    return { confirmed, err: st.err ?? null, confirmationStatus: st.confirmationStatus ?? null };
  }

  /** Current block height — used to detect expired blockhashes after bundle failure. */
  async getBlockHeight() {
    const r = await this.rpc('getBlockHeight', []);
    return r;
  }

  /** Recent signatures for an address (pool deposit polling). Newest first. */
  async getSignaturesForAddress(address, { before = null, until = null, limit = 50 } = {}) {
    const opts = { commitment: 'confirmed', limit };
    if (before) opts.before = before;
    if (until) opts.until = until;
    const r = await this.rpc('getSignaturesForAddress', [address, opts]);
    return r.value ?? [];
  }

  /** Parsed transaction — reads the incoming lamport delta + memo for deposits. */
  async getTransaction(signature) {
    return this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
  }
}

export { encode58, decode58 };
