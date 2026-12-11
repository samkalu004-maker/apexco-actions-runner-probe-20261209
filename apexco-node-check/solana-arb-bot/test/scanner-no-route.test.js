import test from 'node:test';
import assert from 'node:assert/strict';
import { Scanner } from '../src/scanner.js';

const pair = { id: 'BONK/SOL', base: 'BONK', quote: 'SOL', pool: 'meme' };
const config = { tradeAmountUsd: 5, solPriceUsd: 150, pairDepths: { 'BONK/SOL': 'medium' } };

test('venue quote does not retry an unrestricted route when a pinned venue has no route', async () => {
  const calls = [];
  const scanner = new Scanner({
    config,
    jupiter: { quote: async (args) => { calls.push(args); return null; } },
  });

  const result = await scanner.quoteVenues(pair, 'raydium', 'orca');

  assert.equal(result, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].dexes, Scanner.VENUES.raydium);
});

test('ladder skips unavailable venue routes without throwing or fabricating bids', async () => {
  const calls = [];
  const scanner = new Scanner({
    config,
    jupiter: { quote: async (args) => { calls.push(args); return null; } },
  });

  const result = await scanner.scanLadder(pair, { maxQuotes: 6 });

  assert.equal(result, null);
  assert.equal(calls.length, 4);
  assert.ok(calls.every((call) => Array.isArray(call.dexes) && call.dexes.length > 0));
});

test('scanner venue groups include the current Pump.fun, Raydium CP, Launchlab and Meteora DAMM labels', () => {
  assert.ok(Scanner.VENUES.pump.includes('Pump.fun'));
  assert.ok(Scanner.VENUES.pump.includes('Pump.fun Amm'));
  assert.ok(Scanner.VENUES.raydium.includes('Raydium CP'));
  assert.ok(Scanner.VENUES.raydium.includes('Raydium Launchlab'));
  assert.ok(Scanner.VENUES.meteora.includes('Meteora DAMM v2'));
});

test('scanner rejects a same-asset pair before spending quote requests', async () => {
  const calls = [];
  const scanner = new Scanner({
    config,
    jupiter: { quote: async (args) => { calls.push(args); return null; } },
  });

  const result = await scanner.scanLadder({ id: 'SOL/SOL', base: 'SOL', quote: 'SOL' });

  assert.equal(result, null);
  assert.equal(calls.length, 0);
  assert.match(scanner.lastError, /same asset on both sides/i);
});

test('pinned two-leg DEX quote retains verified pool addresses for both legs', async () => {
  const poolA = 'G7mw1d83ismcQJKkzt62Ug4noXCjVhu3eV7U5EMgge6Z';
  const poolB = '31p1hptjhFo6ZD8oBqkfutNXQKGGPyi7YcEAfsyKW777';
  const calls = [];
  const scanner = new Scanner({
    config,
    jupiter: { quote: async (args) => {
      calls.push(args);
      const buy = args.inputMint !== args.outputMint && args.inputMint === 'So11111111111111111111111111111111111111112';
      return {
        inAmount: String(args.amount),
        outAmount: buy ? '100000000' : '99000000',
        routePlan: [{
          percent: 100,
          swapInfo: {
            ammKey: buy ? poolA : poolB,
            label: buy ? 'Raydium' : 'Whirlpool',
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            inAmount: String(args.amount),
            outAmount: buy ? '100000000' : '99000000',
          },
        }],
      };
    } },
  });

  const result = await scanner.quoteVenues(pair, 'raydium', 'orca');
  assert.ok(result);
  assert.equal(result.buyPools[0].ammKey, poolA);
  assert.equal(result.sellPools[0].ammKey, poolB);
  assert.equal(calls.length, 2);
});

test('pinned DEX quote is rejected if it has no concrete pool address', async () => {
  const scanner = new Scanner({
    config,
    jupiter: { quote: async (args) => ({
      inAmount: String(args.amount),
      outAmount: '100000000',
      routePlan: [{
        percent: 100,
        swapInfo: {
          label: args.dexes.includes('Raydium') ? 'Raydium' : 'Whirlpool',
          inputMint: args.inputMint,
          outputMint: args.outputMint,
          inAmount: String(args.amount),
          outAmount: '100000000',
        },
      }],
    }) },
  });
  const result = await scanner.quoteVenues(pair, 'raydium', 'orca');
  assert.equal(result, null);
});
