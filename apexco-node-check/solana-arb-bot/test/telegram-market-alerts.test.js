import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramNotifier, tgMessage } from '../src/telegram.js';

function notifier() {
  const n = new TelegramNotifier({ token: 'test-token', chatId: '12345' });
  n._drain = async () => {};
  return n;
}

test('Telegram market channel accepts allowlisted DEX signals without wallet data', () => {
  const n = notifier();
  const message = tgMessage.dexSignal({
    pair: 'BONK/USDC', buyVenue: 'Orca', sellVenue: 'Raydium',
    profitUsd: 0.12, sizeUsd: 25, sizeQuote: 25, quote: 'USDC', floorText: '$0.10',
    walletNeed: 'secret wallet balance', walletBalance: '999 SOL', executing: true,
  });
  assert.equal(n.sendMarket(message), true);
  assert.match(n.queue[0].text, /SIGNAL ONLY — no orders placed/);
  assert.doesNotMatch(n.queue[0].text, /wallet|999 SOL|executing/i);
});

test('Telegram market channel accepts cross-venue edge as signal only', () => {
  const n = notifier();
  const message = tgMessage.cexArbSignal({
    pair: 'BONK/USDT', buyVenue: 'Binance', sellVenue: 'MEXC',
    buyAsk: 0.00001, sellBid: 0.0000102, netBps: 2, netUsd: 0.01,
    grossBps: 12, feeBps: 10, sizeUsd: 25, wired: true, executable: true,
  });
  assert.equal(n.sendMarket(message), true);
  assert.match(n.queue[0].text, /SIGNAL ONLY — no orders placed/);
  assert.doesNotMatch(n.queue[0].text, /placing orders/i);
});

test('generic Telegram sends and non-market alerts remain blocked', () => {
  const n = notifier();
  assert.equal(n.send('trade filled'), false);
  assert.equal(n.sendMarket('<b>TRADE FILLED</b><i>SIGNAL ONLY — no orders placed.</i>'), false);
  assert.equal(n.sendMarket(tgMessage.readyPairs({ items: [], best: null })), false);
  assert.equal(n.queue.length, 0);
});
