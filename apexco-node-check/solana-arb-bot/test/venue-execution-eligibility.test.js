import test from 'node:test';
import assert from 'node:assert/strict';
import { canExecute, classifyVenueExecutionEligibility, regionBlockError } from '../src/venue-exec.js';
import { venueExecutable } from '../src/venues.js';

test('MEXC authenticated key without SPOT_DEAL_WRITE is not order eligible', () => {
  const result = classifyVenueExecutionEligibility('mexc', {
    apiKeyStatus: 'VALID', spotTradingPermissionEnabled: false, canTrade: true,
  });
  assert.equal(result.credentialsValid, true);
  assert.equal(result.tradePermissionEnabled, false);
  assert.equal(result.executionEligible, false);
});

test('MEXC is eligible only when API key status and spot trade permission are confirmed', () => {
  const result = classifyVenueExecutionEligibility('mexc', {
    apiKeyStatus: 'VALID', spotTradingPermissionEnabled: true, canTrade: true,
  });
  assert.equal(result.executionEligible, true);
});

test('Binance HTTP 451 is a regional block and can never be order eligible', () => {
  const error = 'HTTP 451: Binance refuses requests from this host region';
  assert.equal(regionBlockError(new Error(error)), 'HTTP 451 geo-block');
  const result = classifyVenueExecutionEligibility('binance', { canTrade: true }, error);
  assert.equal(result.regionBlocked, true);
  assert.equal(result.executionEligible, false);
});

test('unknown permissions fail closed for both venues', () => {
  assert.equal(classifyVenueExecutionEligibility('binance', {}).executionEligible, false);
  assert.equal(classifyVenueExecutionEligibility('mexc', { apiKeyStatus: 'VALID' }).executionEligible, false);
});

test('key presence and a wired client alone never pass the execution gate', () => {
  const env = { MEXC_API_KEY: 'configured', MEXC_API_SECRET: 'configured' };
  assert.equal(canExecute('mexc', env), false);
  assert.equal(canExecute('mexc', env, { executionEligible: true, tradePermissionEnabled: true, regionBlocked: false }), true);
  assert.equal(canExecute('mexc', env, { executionEligible: true, tradePermissionEnabled: true, regionBlocked: true }), false);
});

test('scanner never marks a keyed venue executable without verified trading permission', () => {
  const venue = { id: 'mexc', execution: { keys: ['MEXC_API_KEY', 'MEXC_API_SECRET'] } };
  const env = { MEXC_API_KEY: 'present', MEXC_API_SECRET: 'present' };
  assert.equal(venueExecutable(venue, env), false);
  assert.equal(venueExecutable(venue, env, { ok: true }), false);
  assert.equal(venueExecutable(venue, env, { executionEligible: true, tradePermissionEnabled: true }), true);
  assert.equal(venueExecutable(venue, env, { executionEligible: true, tradePermissionEnabled: true, regionBlocked: true }), false);
});


test('per-venue telemetry explains MEXC permission and Binance region rejections', async () => {
  const { buildVenueExecutionTelemetry } = await import('../src/venue-exec.js');
  const env = {
    MEXC_API_KEY: 'present', MEXC_API_SECRET: 'present',
    BINANCE_API_KEY: 'present', BINANCE_API_SECRET: 'present',
  };
  const credentials = [
    { id: 'mexc', label: 'MEXC', keysPresent: true, credentialsValid: true, ok: true,
      tradePermissionEnabled: false, executionEligible: false, regionBlocked: false,
      warnings: ['API key does not include SPOT_DEAL_WRITE'] },
    { id: 'binance', label: 'Binance', keysPresent: true, credentialsValid: false, ok: false,
      tradePermissionEnabled: false, executionEligible: false, regionBlocked: true,
      error: 'HTTP 451: restricted location' },
  ];
  const telemetry = buildVenueExecutionTelemetry(credentials, [
    { id: 'mexc', ok: true, executable: false },
    { id: 'binance', ok: true, executable: false },
  ], { env });
  const mexc = telemetry.find((venue) => venue.id === 'mexc');
  const binance = telemetry.find((venue) => venue.id === 'binance');
  assert.equal(mexc.orderReady, false);
  assert.equal(mexc.scannerEligible, false);
  assert.ok(mexc.reasons.some((reason) => /SPOT_DEAL_WRITE/.test(reason)));
  assert.equal(binance.regionBlocked, true);
  assert.equal(binance.orderReady, false);
  assert.ok(binance.reasons.some((reason) => /region blocked/.test(reason)));
});

test('per-venue telemetry reports deliberately disabled venues without treating them as healthy', async () => {
  const { buildVenueExecutionTelemetry } = await import('../src/venue-exec.js');
  const telemetry = buildVenueExecutionTelemetry([
    { id: 'bybit', label: 'Bybit', keysPresent: false, credentialsValid: false, ok: false,
      tradePermissionEnabled: false, executionEligible: false, regionBlocked: false,
      error: 'keys not set' },
  ], [], { disabledVenues: { bybit: 'Public market data is blocked from this host.' }, env: {} });
  assert.equal(telemetry[0].marketDataIncluded, false);
  assert.equal(telemetry[0].orderReady, false);
  assert.ok(telemetry[0].reasons.some((reason) => /Public market data is blocked/.test(reason)));
});
