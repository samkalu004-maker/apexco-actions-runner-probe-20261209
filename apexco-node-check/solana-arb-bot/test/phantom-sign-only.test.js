import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { validatePhantomMemoTransaction } from '../src/server.js';
import { encode as encode58, decode as decode58 } from '../src/bs58.js';

const MEMO_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
function shortVec(value) {
  const out = [];
  let n = value;
  while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
  out.push(n);
  return Buffer.from(out);
}
function fixture({ wrongMemo = false, extraInstruction = false } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).slice(-32);
  const blockhashBytes = crypto.randomBytes(32);
  const blockhash = encode58(blockhashBytes);
  const memo = 'APEXCO WALLET SIGN TEST unit-test-challenge';
  const memoBytes = Buffer.from(wrongMemo ? memo + '-tampered' : memo);
  const message = Buffer.concat([
    Buffer.from([1, 0, 1]),
    shortVec(2),
    pub,
    decode58(MEMO_PROGRAM),
    blockhashBytes,
    shortVec(extraInstruction ? 2 : 1),
    Buffer.from([1]),
    shortVec(0),
    shortVec(memoBytes.length),
    memoBytes,
  ]);
  const signature = crypto.sign(null, message, privateKey);
  const wire = Buffer.concat([shortVec(1), signature, message]);
  return {
    encoded: wire.toString('base64'),
    challenge: { publicKey: encode58(pub), blockhash, memo },
  };
}

test('accepts a valid one-signer Memo-only transaction signed by the expected wallet', () => {
  const f = fixture();
  const result = validatePhantomMemoTransaction(f.encoded, f.challenge);
  assert.equal(result.messageBytes > 0, true);
  assert.match(result.signature, /^[1-9A-HJ-NP-Za-km-z]+$/);
});

test('rejects a transaction whose memo differs from the issued challenge', () => {
  const f = fixture({ wrongMemo: true });
  assert.throws(() => validatePhantomMemoTransaction(f.encoded, f.challenge), /instructions differ/);
});

test('rejects a transaction with additional instructions', () => {
  const f = fixture({ extraInstruction: true });
  assert.throws(() => validatePhantomMemoTransaction(f.encoded, f.challenge), /Exactly one Memo instruction/);
});

test('rejects a tampered Ed25519 signature', () => {
  const f = fixture();
  const bytes = Buffer.from(f.encoded, 'base64');
  bytes[2] ^= 0x01;
  assert.throws(() => validatePhantomMemoTransaction(bytes.toString('base64'), f.challenge), /signature verification failed/);
});
