import test from 'node:test';
import assert from 'node:assert/strict';
import { assertLiveExecutionEnabled, liveExecutionEnabled } from '../src/live-execution-lock.js';

test('live execution is locked when the deployment flag is missing, blank, zero, or malformed', () => {
  for (const value of [undefined, '', '0', 'true', 'yes']) {
    const env = value === undefined ? {} : { LIVE_EXECUTION_ENABLED: value };
    assert.equal(liveExecutionEnabled(env), false);
    assert.throws(
      () => assertLiveExecutionEnabled(env, 'test order'),
      (error) => error.code === 'LIVE_EXECUTION_LOCKED',
    );
  }
});

test('live execution requires the exact explicit deployment value 1', () => {
  assert.equal(liveExecutionEnabled({ LIVE_EXECUTION_ENABLED: '1' }), true);
  assert.equal(assertLiveExecutionEnabled({ LIVE_EXECUTION_ENABLED: '1' }), true);
});
