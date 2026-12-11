#!/usr/bin/env node
import fs from 'node:fs';
import dns from 'node:dns';
// Prefer IPv4: on many Windows setups a broken IPv6 route makes the first
// HTTPS connect hang for minutes before falling back.
dns.setDefaultResultOrder('ipv4first');
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { loadConfig } from './config.js';
import { runWorker } from './worker-control.js';

const arg = (flag, fallback = undefined) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const cmd = process.argv[2] ?? 'interactive';

function loadEnvInto(envFile) {
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
// The dedicated worker receives only its service environment; it must not load
// local .env files that may contain legacy exchange, Telegram or wallet secrets.
// Isolated dashboard instances also skip local files and use supervisor config.
if (!process.env.ISOLATED_INSTANCE && cmd !== 'worker') {
  // The bot folder ships its own .env carrying POOL_ENABLED=1 and the
  // POOL_FILE path. The project-root .env is empty (and gitignored), and a
  // hosting platform often only passes through variables it knows about — so a
  // deployed Worker that boots `node src/index.js` would never see
  // POOL_ENABLED and the pool ledger would never boot. Load the bot folder's
  // .env first (its keys override the empty project-root copy), then the
  // project-root copy for anything the bot folder leaves out.
  const botEnv = path.join(path.dirname(fileURLToPath(import.meta.url)), '.env');
  if (fs.existsSync(botEnv)) loadEnvInto(botEnv);
  loadEnvInto(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env'));
}

// Watch-only address via --address flag (no keypair, no trading).
if (arg('--address')) process.env.SOLANA_WALLET_ADDRESS = arg('--address');
// Only pass overrides that were actually provided, so .env values survive.
async function main() {
  if (cmd === 'agents') {
    throw new Error('The legacy agent cluster is disabled in the Solana-only release.');
  }
  if (cmd === 'scan' || cmd === 'trade') {
    throw new Error('Legacy quote scanner and direct trade CLI are disabled in the Solana-only release. Use the read-only dashboard until the Devnet atomic route pipeline is implemented.');
  }
  // Resolve config first
  const overrides = {};
  if (arg('--interval')) overrides.scanIntervalMs = Number(arg('--interval'));
  if (arg('--min-bps')) overrides.minProfitBps = Number(arg('--min-bps'));
  if (arg('--amount')) overrides.tradeAmountUsd = Number(arg('--amount'));
  if (arg('--port')) overrides.port = Number(arg('--port'));
  const config = await loadConfig(overrides);

  // The monitor worker is intentionally independent of the legacy Bot graph.
  // It does not construct exchange clients, Telegram commands or agent jobs.
  if (cmd === 'worker') {
    await runWorker({ config });
    return;
  }

  // Dashboard-only modules are loaded after the worker early return, keeping
  // Telegram, agent stores and the legacy dashboard graph out of the worker.
  const { restoreSupabaseState, queueSupabaseState } = await import('./supabase-state.js');

  // Restore durable server-side ledgers before constructors read their local
  // files. Local atomic files remain the fast write-through cache/fallback.
  const defaultMemoryFile = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'memory.json');
  const requestedMemoryFile = process.env.MEMORY_FILE || defaultMemoryFile;
  const writableLocation = (filePath) => {
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.apexco-memory-write-' + process.pid);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return true;
    } catch { return false; }
  };
  const memoryFile = [requestedMemoryFile, defaultMemoryFile, path.join(os.tmpdir(), 'apexco-memory-' + process.pid + '.json')]
    .find((candidate, index, all) => all.indexOf(candidate) === index && writableLocation(candidate));
  if (!memoryFile) throw new Error('No writable local cache path for memory ledger');
  if (memoryFile !== requestedMemoryFile) {
    console.warn('[memory] configured MEMORY_FILE is not writable; using a writable cache so Supabase can restore the durable ledger');
  }
  // TradeMemory reads the same path we restore into; keep its constructor and
  // future atomic saves aligned with the writable cache selected above.
  process.env.MEMORY_FILE = memoryFile;
  await restoreSupabaseState('memory', memoryFile);
  if (config.pool?.enabled && config.pool.file) {
    await restoreSupabaseState('pool', config.pool.file);
  }

  // Dashboard-only compatibility shell. The worker path above never loads it.
  const [{ Bot }, { startServer }] = await Promise.all([
    import('./bot.js'),
    import('./server.js'),
  ]);
  const bot = new Bot({ config });
  if (cmd === 'dashboard-remote') {
    startServer({ bot, port: config.port, token: config.dashboardToken, host: config.dashboardHost, remote: true });
    console.log('APEXCO remote dashboard ready in read-only Solana-only mode.');
    return;
  }
  // Seed a first durable snapshot even before the first realized trade or
  // pool mutation. This also proves the Render service can reach Supabase.
  if (cmd !== 'dashboard-remote') {
    bot.memory.save();
    if (bot.pool) queueSupabaseState('pool', bot.pool.data);
  }
  if (cmd === 'dashboard') {
    startServer({ bot, port: config.port, token: config.dashboardToken, host: config.dashboardHost });
    console.log('APEXCO Terminal is running in read-only Solana-only mode.');
    console.log('Legacy quote scanning, CEX execution, agent jobs, and wallet signing are disabled.');
    console.log('Devnet route discovery and atomic transaction simulation are not yet connected.');
  } else if (cmd === 'interactive') {
    startServer({ bot, port: config.port, token: config.dashboardToken, host: config.dashboardHost });
    console.log('Interactive trading CLI is disabled in the Solana-only release. Dashboard is read-only.');
  } else {
    console.log(`Usage: node src/index.js [dashboard|worker|dashboard-remote]
  dashboard         read-only Solana-only dashboard
  worker            monitor worker; legacy scanner remains stopped
  dashboard-remote  authenticated read-only dashboard`);
  }
  process.on('SIGINT', () => { bot.stop(); process.exit(0); });
}

main().catch((err) => { console.error(err); process.exit(1); });
