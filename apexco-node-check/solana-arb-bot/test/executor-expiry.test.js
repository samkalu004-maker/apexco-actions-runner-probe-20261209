import test from 'node:test';
import assert from 'node:assert/strict';
import { Executor } from '../src/executor.js';

function executorWithHeight(height) {
  const executor = new Executor({
    config: {
      keypair: { publicKey: { toBase58: () => '11111111111111111111111111111111' } },
      jitoEnabled: true,
    },
  });
  executor.connection = { getBlockHeight: async () => height };
  return executor;
}

test('blockhash expiry is true only after chain height passes lastValidBlockHeight', async () => {
  const executor = executorWithHeight(101);
  assert.equal(await executor._awaitBlockhashExpiry(100, 10), true);
});

test('blockhash expiry returns false when the deadline passes before chain expiry', async () => {
  const executor = executorWithHeight(100);
  assert.equal(await executor._awaitBlockhashExpiry(100, 1), false);
});

test('missing lastValidBlockHeight is never treated as proof of expiry', async () => {
  const executor = executorWithHeight(999);
  assert.equal(await executor._awaitBlockhashExpiry(undefined, 10), false);
});
