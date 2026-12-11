import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { GateClient } from '../src/gate.js';

test('Gate.io signs v4 read requests with HMAC-SHA512 and omits credentials from URL', async () => {
  let requested;
  const client = new GateClient({
    apiKey: 'test-key',
    apiSecret: 'test-secret',
    fetchImpl: async (url, options) => {
      requested = { url, options };
      return { ok: true, status: 200, text: async () => '[{"currency":"USDT","available":"1"}]' };
    },
  });
  const fixed = client.signature('GET', '/api/v4/spot/accounts', '', '', '1700000000');
  const bodyHash = crypto.createHash('sha512').update('').digest('hex');
  const expected = crypto.createHmac('sha512', 'test-secret')
    .update(['GET', '/api/v4/spot/accounts', '', bodyHash, '1700000000'].join('\n')).digest('hex');
  assert.equal(fixed.sign, expected);
  const result = await client.keyCheck();
  assert.equal(result.accountReadVerified, true);
  assert.equal(result.accountCount, 1);
  assert.equal(requested.options.headers.KEY, 'test-key');
  assert.match(requested.options.headers.SIGN, /^[a-f0-9]{128}$/);
  assert.equal(requested.url, 'https://api.gateio.ws/api/v4/spot/accounts');
  assert.equal(result.canTrade, null);
  assert.equal(result.withdrawalPermissionEnabled, null);
});
