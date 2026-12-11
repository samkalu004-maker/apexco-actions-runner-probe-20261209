import test from 'node:test';
import assert from 'node:assert/strict';
import { isSolanaOnlyApiRequestAllowed } from '../src/solana-only-mode.js';

test('Solana-only release permits only read-only status endpoints', () => {
  for (const route of ['/api/state', '/api/execution-mode', '/api/events']) {
    assert.equal(isSolanaOnlyApiRequestAllowed('GET', route), true, route);
  }
});

test('Solana-only release blocks legacy scanner, CEX, agent, pool and signing endpoints', () => {
  for (const [method, route] of [
    ['POST', '/api/trade'],
    ['POST', '/api/cex/trade'],
    ['POST', '/api/scan'],
    ['POST', '/api/start'],
    ['POST', '/api/auto'],
    ['POST', '/api/paper-trade'],
    ['POST', '/api/wallet/sign-test/prepare'],
    ['POST', '/api/wallet/sign-test/verify'],
    ['POST', '/api/agents/jobs'],
    ['POST', '/api/pool/withdraw/settle'],
    ['GET', '/api/cex/floors'],
    ['GET', '/api/paper-trade/status'],
    ['GET', '/api/agents/status'],
    ['GET', '/api/wallet/balance'],
    ['GET', '/api/scalp-results'],
    ['POST', '/api/events'],
    ['POST', '/mcp'],
    ['GET', '/mcp'],
    ['POST', '/hooks/helius'],
    ['POST', '/pool/register'],
    ['GET', '/pool/member'],
    ['POST', '/pool/withdraw'],
    ['GET', '/pool/withdraw'],
  ]) {
    assert.equal(isSolanaOnlyApiRequestAllowed(method, route), false, method + ' ' + route);
  }
});

test('Solana-only API guard does not alter health, auth and static routes', () => {
  assert.equal(isSolanaOnlyApiRequestAllowed('GET', '/healthz'), true);
  assert.equal(isSolanaOnlyApiRequestAllowed('GET', '/worker-healthz'), true);
  assert.equal(isSolanaOnlyApiRequestAllowed('POST', '/auth/login'), true);
  assert.equal(isSolanaOnlyApiRequestAllowed('GET', '/'), true);
});
