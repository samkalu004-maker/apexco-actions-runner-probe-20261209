import test from 'node:test';
import { encode as encodeBase58 } from '../src/bs58.js';
import assert from 'node:assert/strict';
import {
  derivePumpSwapFeeConfig,
  derivePumpSwapGlobalConfig,
  derivePumpSwapPool,
  findProgramAddress,
  PUMP_SWAP_PROGRAM_ID,
} from '../src/solana-pda.js';

test('PumpSwap global config PDA matches the official address and bump', () => {
  assert.deepEqual(derivePumpSwapGlobalConfig(), {
    address: 'ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw',
    bump: 255,
  });
});

test('Pump Fees config PDA matches the published PumpSwap fee-config address', () => {
  assert.deepEqual(derivePumpSwapFeeConfig(), {
    address: '5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx',
    bump: 255,
  });
});

test('PumpSwap event authority PDA matches the official address', () => {
  assert.deepEqual(
    findProgramAddress([Buffer.from('__event_authority')], PUMP_SWAP_PROGRAM_ID),
    { address: 'GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR', bump: 255 },
  );
});

test('PDA derivation rejects invalid seed counts and program ids', () => {
  assert.throws(() => findProgramAddress(Array.from({ length: 16 }, () => Buffer.alloc(1)), PUMP_SWAP_PROGRAM_ID));
  assert.throws(() => findProgramAddress([Buffer.alloc(33)], PUMP_SWAP_PROGRAM_ID));
  assert.throws(() => findProgramAddress([Buffer.from('global_config')], 'not-a-program-id'));
});


test('PumpSwap pool PDA uses the canonical index/creator/base/quote seed order', () => {
  const key = (byte) => encodeBase58(Buffer.alloc(32, byte));
  assert.deepEqual(derivePumpSwapPool(42, key(7), key(1), key(3)), {
    address: 'EDyNKgFBm55JjR9eQe8ZjSf189zt3LZ1xXzrKY5pfX61',
    bump: 255,
  });
});
