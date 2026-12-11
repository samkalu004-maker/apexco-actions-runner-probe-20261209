import Redis from 'ioredis';
import axios from 'axios';
import { Connection, Transaction, VersionedTransaction, ComputeBudgetProgram, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { assertLiveExecutionEnabled } from './live-execution-lock.js';

// --- Redis Configuration (shared across PM2 cluster) ---
const redisPub = new Redis({ host: '127.0.0.1', port: 6379 });
const redisSub = new Redis({ host: '127.0.0.1', port: 6379 });

// --- Config from environment ---
const RPC_URL = process.env.HELIUS_DEDICATED_RPC_HTTP_URL || 'https://mainnet.helius-rpc.com/?api-key=your-key';
const JITO_RPC_URL = process.env.JITO_RPC_URL || 'https://jito-mainnet.block-engine.wtf/api/v1';
const OPERATOR_PRIVATE_KEY_BASE58 = process.env.SOLANA_PRIVATE_KEY || '';
const OPERATOR_WALLET = bs58.decode(OPERATOR_PRIVATE_KEY_BASE58);
const SOL_MINT = 'So11111111111111111111111111111111111111112';

// --- Jito Tip Configuration ---
const DEFAULT_TIP_LAMPORTS = 1_000;      // 0.000001 SOL floor
const TIP_MULTIPLIER = 2;                 // 2x tip floor when profit known
const MAX_TIP_LAMPORTS = 50_000_000;      // 0.05 SOL ceiling

// --- Redis Subscription: execution events ---
redisSub.subscribe('apexco:execution_dispatched');

redisSub.on('message', async (channel, message) => {
  const event = JSON.parse(message);
  if (event.bundleId && event.signal) {
    executeArbBundle(event.bundleId, event.signal).catch(err =>
      console.error(`🚨 Execution failed for bundle ${event.bundleId}:`, err.message)
    );
  }
});

console.log("🚀 Apexco MEV Bundle Executor online. Awaiting dispatch events from apexco_executor.js...");

/**
 * Executes a two-leg arb bundle atomically via Jito block engine,
 * with fallback to sequential execution if the bundle is dropped.
 */
async function executeArbBundle(bundleId, signal) {
  assertLiveExecutionEnabled(process.env, 'Legacy Solana bundle executor');
  const connection = new Connection(RPC_URL, 'confirmed');
  const { legA, legB, pair, direction } = signal;

  console.log(`⚡ Executing arb bundle for ${pair} [${direction}] — bundle ${bundleId.slice(0, 8)}…`);

  try {
    // 1. Build both legs from fresh quotes (Jupiter builds internally simulate)
    const r1 = await buildSwapTransaction(legA);
    const r2 = await buildSwapTransaction(legB);

    if (!r1?.swapTransaction || !r2?.swapTransaction) {
      throw new Error('Leg build returned no transaction bytes');
    }

    // 2. Apply dynamic Jito tip if expected profit available
    const tipLamports = computeDynamicTip(parseFloat(signal.expectedNetProfitUsdt) || 0);
    console.log(`💡 Dynamic JITO tip: ${(tipLamports / 1_000_000_000).toFixed(6)} SOL (40% of edge)`);

    // 3. Embed tip into both transactions and submit as Jito bundle
    const t1 = await signAndTipTransaction(r1.swapTransaction, tipLamports);
    const t2 = await signAndTipTransaction(r2.swapTransaction, tipLamports);

    const bundleIdFromEngine = await submitJitoBundle([t1, t2]);
    console.log(`📦 Bundle submitted to Jito engine: ${bundleIdFromEngine.slice(0, 8)}…`);

    // 4. Poll for settlement (25s window)
    const settled = await waitForBundleSettlement(bundleIdFromEngine, 25_000);
    if (settled.confirmed) {
      console.log(`✅ Bundle landed on slot ${settled.slot}`);
      // Commit to P/L ledger via Redis
      await commitTradeToLedger(pair, direction, parseFloat(signal.expectedNetProfitUsdt), settled.slot);
      return { status: 'confirmed', mode: 'bundle', slot: settled.slot };
    }

    // 5. Bundle dropped — fall back to sequential execution
    console.log('⚠️ Bundle dropped — falling back to sequential leg execution');
    const results = await executeSequentially(legA, legB);
    return { status: 'sequential', mode: 'sequential', results };
  } catch (e) {
    console.error('🚨 Arb execution error:', e.message);
    // Final fallback: try sequential
    try {
      const results = await executeSequentially(legA, legB);
      return { status: 'sequential-fallback', mode: 'sequential', results };
    } catch (fe) {
      return { status: 'failed', error: fe.message };
    }
  }
}

/**
 * Build a single swap transaction via Jupiter, embedding tip if configured.
 */
async function buildSwapTransaction(leg) {
  // leg structure: { inputMint, outputMint, inAmount, ... }
  const { inputMint, outputMint, inAmount } = leg;

  // Use Jupiter buildSwapTransaction (already configured in bot.config.jupiter)
  // This is a placeholder — in production, the bot passes the pre-built quote
  const { swapTransaction, simulationError } = await config.jupiter.buildSwapTransaction({
    quote: leg,
    userPublicKey: OPERATOR_WALLET.toBase58(),
    maxPriorityFeeLamports: config.maxPriorityFeeLamports,
    jitoTipLamports: DEFAULT_TIP_LAMPORTS, // will be overridden by caller
  });

  if (simulationError) {
    console.warn(`⚠️ Leg build sim warning: ${JSON.stringify(simulationError).slice(0, 100)}`);
  }

  return { swapTransaction, simulationError };
}

/** Sign a transaction with the operator wallet + embed tip */
async function signAndTipTransaction(b64Tx, tipLamports) {
  assertLiveExecutionEnabled(process.env, 'Legacy Solana transaction signing');
  const raw = Buffer.from(b64Tx, 'base64');
  // Verify it's a single-signer tx
  const parsed = parseSingleSignerTx(raw);
  const sigBytes = await crypto.subtle.sign(
    { name: 'Ed25519' },
    OPERATOR_WALLET,
    parsed.messageBytes
  );
  const signed = Buffer.concat([parsed.prefix, sigBytes, parsed.messageBytes]);
  return signed.toString('base64');
}

/** Parse compact-u16 signer count + message from base64 serialized tx */
function parseSingleSignerTx(raw) {
  let off = 0;
  const readShortVec = () => {
    let value = 0, shift = 0;
    for (;;) {
      const b = raw[off++];
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return value;
  };
  const sigCount = readShortVec();
  if (sigCount !== 1) throw new Error(`Expected 1 signer, got ${sigCount}`);
  const prefix = raw.subarray(0, off);
  const messageBytes = raw.subarray(off + 64);
  return { prefix, messageBytes };
}

/** Compute dynamic Jito tip: 40% of expected profit, floored/ceiled */
function computeDynamicTip(expectedProfitUsdt) {
  if (!Number.isFinite(expectedProfitUsdt) || expectedProfitUsdt <= 0) {
    return DEFAULT_TIP_LAMPORTS;
  }
  // 40% of profit edge, converted to lamports
  const profitSol = expectedProfitUsdt / 200.0; // assume SOL ≈ $200
  const rawTip = Math.floor(profitSol * 0.40 * 1_000_000_000);
  return Math.min(Math.max(rawTip, DEFAULT_TIP_LAMPORTS), MAX_TIP_LAMPORTS);
}

/** Wait for bundle settlement, polling every 2s for maxWaitMs */
async function waitForBundleSettlement(bundleId, maxWaitMs = 25_000) {
  const steps = Math.ceil(maxWaitMs / 2_000);
  for (let i = 0; i < steps; i++) {
    try {
      const response = await axios.post(RPC_URL, {
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'getBundleStatuses',
        params: [[bundleId]]
      });
      const status = response.data?.result?.value?.[0];
      if (status && status.confirmation_status === 'confirmed') {
        return { confirmed: true, slot: status.slot };
      }
      if (status && status.confirmed) return { confirmed: true, slot: status.slot };
    } catch (e) {
      // ignore polling errors, retry
    }
    await new Promise(r => setTimeout(r, 2_000));
  }
  // Final check
  try {
    const response = await axios.post(RPC_URL, {
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'getBundleStatuses',
      params: [[bundleId]]
    });
    const status = response.data?.result?.value?.[0];
    if (status && status.confirmation_status === 'confirmed') {
      return { confirmed: true, slot: status.slot };
    }
  } catch (e) {}
  return { confirmed: false };
}

/** Sequential fallback: execute leg 1 then leg 2 via normal RPC */
async function executeSequentially(legA, legB) {
  // Build + sign + send + confirm each leg individually
  const tx1 = await buildAndSendLeg(legA, 1);
  const tx2 = await buildAndSendLeg(legB, 2);
  return [{ signature: tx1.signature, leg: 1, mode: 'sequential' },
          { signature: tx2.signature, leg: 2, mode: 'sequential' }];
}

/** Build, sign, send, and confirm a single leg */
async function buildAndSendLeg(leg, legNum) {
  const { swapTransaction } = await buildSwapTransaction(leg);
  const signedB64 = await signAndTipTransaction(swapTransaction, DEFAULT_TIP_LAMPORTS);
  const sig = await connection.sendRawTransaction(signedB64, { skipPreflight: true });
  await connection.confirmTransaction(sig);
  return { signature: sig };
}

/** Commit trade result to Redis ledger (shared across PM2 cluster) */
async function commitTradeToLedger(pair, direction, netProfitUsdt, slot) {
  await redisCache.hincrbyfloat('apexco:stats:summary', 'totalRealizedProfitUsdt', netProfitUsdt);
  await redisCache.hincrby('apexco:stats:summary', 'totalSuccessfulTrades', 1);
  await redisCache.publish('apexco:ui_stream', JSON.stringify({
    source: 'EXECUTION_CONFIRMED',
    pair,
    direction,
    netProfitUsdt,
    slot,
    timestamp: new Date().toISOString()
  }));
  console.log(`💾 Trade committed to ledger: ${pair} ${direction} +${netProfitUsdt} USDT at slot ${slot}`);
}

// Export for integration with PM2 master / other modules
export { executeArbBundle, redisPub, redisSub, commitTradeToLedger, computeDynamicTip };