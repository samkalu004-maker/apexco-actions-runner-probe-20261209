import test from 'node:test';
import assert from 'node:assert/strict';
import { CEX_VENUES, binancePublicBackoffStatus } from '../src/venues.js';

const binance = CEX_VENUES.find((venue) => venue.id === 'binance');

test('Binance 418 IP ban trips a process-wide circuit breaker without retrying another host', async () => {
  const blockedUntil = Date.now() + 120_000;
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: false,
      status: 418,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        code: -1003,
        msg: 'Way too much request weight used; IP banned until ' + blockedUntil,
      }),
    };
  };

  await assert.rejects(() => binance.fetchTickers({ fetchImpl }), /HTTP 418: Binance rate limit/);
  assert.equal(calls, 1);
  assert.equal(binancePublicBackoffStatus().blocked, true);
  assert.equal(new Date(binancePublicBackoffStatus().blockedUntil).getTime(), blockedUntil);

  await assert.rejects(() => binance.fetchTickers({
    fetchImpl: async () => { calls += 1; throw new Error('must not call while banned'); },
  }), /circuit breaker active/);
  assert.equal(calls, 1);
});
