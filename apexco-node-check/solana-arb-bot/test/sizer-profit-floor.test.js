import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseSize } from '../src/sizer.js';

test('absolute USD floor is evaluated independently at each DEX size rung', () => {
  const rungs = [
    { sizeUsd: 20, netBps: 30, profitUsd: 0.06 },
    { sizeUsd: 50, netBps: 30, profitUsd: 0.15 },
  ];
  const result = chooseSize(rungs, 10, 0.10);
  assert.equal(result.reason, 'floor-clearing');
  assert.equal(result.best.sizeUsd, 50);
  assert.equal(result.maxViableUsd, 50);
});

test('positive but sub-dollar-floor rungs are not labelled floor-clearing', () => {
  const result = chooseSize([
    { sizeUsd: 20, netBps: 30, profitUsd: 0.06 },
    { sizeUsd: 50, netBps: 15, profitUsd: 0.075 },
  ], 10, 0.10);
  assert.equal(result.reason, 'below-floor');
  assert.equal(result.best.sizeUsd, 20);
  assert.equal(result.maxViableUsd, null);
});

test('per-rung USD floor never overrides a stricter bps floor', () => {
  const result = chooseSize([
    { sizeUsd: 20, netBps: 20, profitUsd: 0.04 },
    { sizeUsd: 50, netBps: 20, profitUsd: 0.10 },
  ], 25, 0.10);
  assert.equal(result.reason, 'below-floor');
});
