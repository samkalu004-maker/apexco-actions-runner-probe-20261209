import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../src/public/solana.html', import.meta.url), 'utf8');

test('Solana dashboard contains one syntactically valid inline script', () => {
  const openTag = '<script>';
  const closeTag = '</script>';
  const start = html.indexOf(openTag);
  const end = html.indexOf(closeTag, start + openTag.length);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  assert.equal(html.indexOf(openTag, start + openTag.length), -1);
  assert.doesNotThrow(() => new vm.Script(html.slice(start + openTag.length, end)));
  assert.match(html, /DEVNET · PAPER SIMULATION ONLY/);
  assert.match(html, /MAINNET SIGNING LOCKED/);
  assert.match(html, /SOL → SPL token → SOL/);
  assert.match(html, /Montera/);
  assert.match(html, /ATOMIC CPI ADAPTER · VALIDATION PENDING/);
  assert.match(html, /RELEASE PIPELINE · CURRENT GATES/);
  assert.match(html, /PROTOCOL QUOTES/);
  assert.match(html, /DEVNET SIMULATION/);
  assert.match(html, /PHANTOM MAINNET/);
  assert.match(html, /pipeline-pools/);
  assert.match(html, /PUMPSWAP PARTIAL · INPUT REQUIRED/);
  assert.match(html, /pipeline-quotes/);
  assert.match(html, /QUOTE ONLY · NOT EXECUTABLE/);
  assert.match(html, /Phantom's browser connection/);
  assert.match(html, /Mainnet approval flow/);
});

test('Solana dashboard remains read-only and does not expose execution controls', () => {
  assert.ok(html.includes("fetch('/api/state'"));
  assert.ok(!html.includes("fetch('/api/trade'"));
  assert.ok(!html.includes("fetch('/api/auto'"));
  assert.ok(!html.includes("fetch('/api/start'"));
  assert.ok(!html.includes("fetch('/api/scan'"));
  assert.ok(html.toLowerCase().includes('no transaction can be submitted from this interface'));
  assert.ok(html.includes('Transfers / withdrawals'));
});

test('dashboard displays discovery and paper status without fabricating routes', () => {
  assert.ok(html.includes('discovery.poolCount'));
  assert.ok(html.includes('discovery.candidateRouteCount'));
  assert.ok(html.includes('CANDIDATE · QUOTE ADAPTER REQUIRED'));
  assert.ok(html.includes('ATOMIC DEVNET SIMULATED'));
});
