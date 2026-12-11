import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
const worker = fs.readFileSync(path.join(root, 'src/worker-control.js'), 'utf8');

test('remote dashboard routes credential checks through the live worker command queue', () => {
  assert.match(server, /p === '\/api\/keys\/check' && req\.method === 'GET'/);
  assert.match(server, /readRemoteWorker\(\)/);
  assert.match(server, /enqueueRemoteCommand\(\s*'refresh_status', req, \{ action: 'credential_check'/);
  assert.match(server, /apexco_commands\?id=eq\./);
  assert.match(server, /command\.result\?\.type !== 'credential_check'/);
  assert.match(server, /worker did not complete/i);
});

test('scanner worker performs only the read-only credentialCheck for that command', () => {
  assert.match(worker, /command\.payload\?\.action === 'credential_check'/);
  assert.match(worker, /const \{ credentialCheck \} = await import\('\.\/venue-exec\.js'\)/);
  assert.match(worker, /result = \{ type: 'credential_check', \.\.\.check, readOnly: true \}/);
  assert.match(worker, /case 'refresh_status'/);
  assert.doesNotMatch(worker, /marketOrder\(/);
});
