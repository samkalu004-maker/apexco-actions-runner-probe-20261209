import http from 'node:http';
import os from 'node:os';
import { PaperTrader } from './paper-trader.js';
import { scanDevnetPools } from './solana-pool-discovery.js';
import { buildUnsignedPumpSwapRoundTrip } from './solana-transaction-builder.js';
import { simulateDevnetAtomicRoute } from './devnet-simulation.js';
import { quoteRaydiumClmmDiscovery } from './raydium-clmm-quote.js';

const HEARTBEAT_MS = Math.max(5000, Number(process.env.APEXCO_HEARTBEAT_MS) || 15000);
const POLL_MS = Math.max(1000, Number(process.env.APEXCO_COMMAND_POLL_MS) || 2500);
const HEARTBEAT_STALE_MS = Math.max(45000, HEARTBEAT_MS * 3);
const POOL_DISCOVERY_INTERVAL_MS = Math.max(60000, Number(process.env.SOLANA_POOL_DISCOVERY_INTERVAL_MS) || 300000);

function credentials() {
  let url = String(process.env.SUPABASE_URL || '').trim();
  while (url.endsWith('/')) url = url.slice(0, -1);
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) throw new Error('Worker requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  return { url, key };
}

function headers(key, extra = {}) {
  return {
    apikey: key,
    Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    ...extra,
  };
}

async function supabase(path, options = {}) {
  const { url, key } = credentials();
  const response = await fetch(url + '/rest/v1/' + path, {
    ...options,
    headers: headers(key, options.headers || {}),
    signal: AbortSignal.timeout(10000),
  });
  const body = await response.text();
  if (!response.ok) throw new Error('Supabase ' + response.status + ': ' + body.slice(0, 300));
  return body ? JSON.parse(body) : null;
}

function startHealthServer(port, host, getStatus) {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path !== '/healthz' && path !== '/readyz') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'not found' }));
    }
    const status = getStatus();
    const heartbeatAgeMs = status.lastHeartbeatAt ? Math.max(0, Date.now() - Date.parse(status.lastHeartbeatAt)) : null;
    const heartbeatFresh = Number.isFinite(heartbeatAgeMs) && heartbeatAgeMs <= HEARTBEAT_STALE_MS;
    const ready = status.state === 'running' && heartbeatFresh;
    res.writeHead(ready ? 200 : 503, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      ok: ready,
      role: 'apexco-solana-monitor-worker',
      workerId: status.workerId,
      state: status.state,
      uptime: Math.round(process.uptime()),
      lastHeartbeatAt: status.lastHeartbeatAt,
      heartbeatAgeMs,
      heartbeatFresh,
      lastScanAt: status.lastScanAt,
      lastScanOk: status.lastScanOk,
    }));
  });
  server.listen(port, host, () => console.log('[worker] health endpoint listening on ' + host + ':' + port));
  return server;
}

export async function runWorker({ config }) {
  const auth = credentials();
  // Solana-only release: exchange credential discovery is intentionally not loaded.
  // The legacy scanner remains in the repository but is not started by this worker.
  console.log('[worker] Solana-only mode: legacy CEX and quote-only scanner disabled.');
  const workerId = String(process.env.APEXCO_WORKER_ID || (os.hostname() + '-' + process.pid)).slice(0, 120);
  const paperLedgerScope = String(process.env.RENDER_SERVICE_ID || process.env.RENDER_SERVICE_NAME || workerId.split('-hibernate-')[0]).slice(0, 120);
  let restoredPaperLedgerState = null;
  let paperLedgerPersistenceReady = false;
  try {
    const previousStatuses = await supabase('apexco_worker_status?select=details,updated_at&order=updated_at.desc&limit=100');
    if (!Array.isArray(previousStatuses)) throw new Error('paper_ledger_restore_query_invalid');
    const previous = previousStatuses.find((row) => row?.details?.paperLedgerScope === paperLedgerScope
      && row?.details?.paperTradingLedger?.schemaVersion === 2
      && row?.details?.paperTradingLedger?.ledgerId === paperLedgerScope);
    restoredPaperLedgerState = previous?.details?.paperTradingLedger || null;
    paperLedgerPersistenceReady = true;
  } catch (error) {
    console.warn('[worker] Paper ledger restore unavailable; progression remains disabled:', String(error?.message || error).slice(0, 180));
  }
  let paperTrader = new PaperTrader({ workerId, ledgerId: paperLedgerScope, state: restoredPaperLedgerState });
  let paperLedgerActive = process.env.SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED === '1'
    && paperLedgerPersistenceReady && paperTrader.summary().tradesRecorded > 0;
  const state = {
    workerId,
    state: 'starting',
    lastHeartbeatAt: null,
    lastScanAt: null,
    lastScanOk: null,
    lastError: null,
    stopping: false,
    discoveryPaused: false,
  };
  let poolDiscovery = {
    status: 'pending',
    chain: 'solana',
    network: 'devnet',
    pools: [],
    errors: [],
    executableRoutes: [],
    executableRouteCount: 0,
    reason: 'Initial Devnet pool identity scan has not completed.',
  };
  let poolDiscoveryBusy = false;
  let atomicSimulationBusy = false;
  let lastAtomicSimulation = { status: 'disabled', reason: 'SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED is not set.' };
  let lastRaydiumClmmQuoteStatus = { status: 'not_run', quoteCount: 0, candidateCount: 0 };

  // A worker must never accidentally enable execution from an inherited env.
  if (config.autoTrade || config.binance?.autoTrade || process.env.AUTO_TRADE === '1' || process.env.CEX_AUTO_TRADE === '1') {
    throw new Error('Scanner worker refused to start: automatic trading must remain disabled during separation rollout');
  }

  const health = startHealthServer(config.port, config.dashboardHost, () => state);
  const writeStatus = async (extra = {}) => {
    const now = new Date().toISOString();
    const row = {
      worker_id: workerId,
      status: state.state,
      last_heartbeat_at: now,
      last_scan_at: state.lastScanAt,
      last_scan_ok: state.lastScanOk,
      last_error: state.lastError,
      details: {
        role: 'solana-devnet-paper-monitor',
        productScope: 'solana_dex_only',
        devnetRoutePipelineReady: false,
        unsignedTransactionBuilderCodePresent: true,
        rpcSimulationVerifierCodePresent: true,
        raydiumClmmUnsignedBuilderCodePresent: true,
        raydiumClmmSimulationVerifierCodePresent: true,
        raydiumClmmQuoteEngineReady: false, // source and worker path exist; on-chain parity remains unverified
        raydiumClmmWorkerRouteConnected: true,
        raydiumClmmStatus: 'read_only_static_fee_quote_worker_connected_simulation_not_verified',
        raydiumClmmPoolCount: (poolDiscovery.pools || []).filter((pool) => pool.protocol === 'raydiumClmm').length,
        raydiumClmmFeeConfigValidatedPoolCount: (poolDiscovery.pools || []).filter((pool) =>
          pool.protocol === 'raydiumClmm' && pool.raydiumClmmConfigValidated === true).length,
        raydiumClmmBasePoolStateValidCount: (poolDiscovery.pools || []).filter((pool) =>
          pool.protocol === 'raydiumClmm' && pool.basePoolStateValid === true).length,
        raydiumClmmDynamicFeePoolCount: (poolDiscovery.pools || []).filter((pool) =>
          pool.protocol === 'raydiumClmm' && pool.dynamicFeeEnabled === true).length,
        raydiumClmmCandidateCount: (poolDiscovery.routeCandidates || []).filter((route) =>
          route.legA?.protocol === 'raydiumClmm' && route.legB?.protocol === 'raydiumClmm').length,
        raydiumClmmQuoteEngineSourcePresent: true,
        raydiumClmmQuoteEngineMode: 'read_only_static_fee_classic_spl_tick_walk_default_bitmap_no_limit_orders',
        raydiumClmmQuoteWorkerConnected: true,
        raydiumClmmQuoteStatus: {
          status: lastRaydiumClmmQuoteStatus.status,
          snapshotSlot: lastRaydiumClmmQuoteStatus.snapshotSlot || null,
          amountInLamports: lastRaydiumClmmQuoteStatus.amountInLamports || null,
          candidateCount: lastRaydiumClmmQuoteStatus.candidateCount || 0,
          quoteCount: lastRaydiumClmmQuoteStatus.quoteCount || 0,
          bestGrossProfitRaw: lastRaydiumClmmQuoteStatus.bestGrossProfitRaw || null,
          networkAndPriorityFeesIncluded: false,
          executionEligible: false,
          paperLedgerEligible: false,
          errors: (lastRaydiumClmmQuoteStatus.errors || []).slice(0, 10),
        },
        raydiumClmmQuotedRouteCount: lastRaydiumClmmQuoteStatus.quoteCount || 0,
        raydiumClmmBestGrossProfitRaw: lastRaydiumClmmQuoteStatus.bestGrossProfitRaw || null,
        raydiumClmmExecutionEligibility: 'blocked_until_real_atomic_devnet_simulation_and_quote_crosscheck',
        workerRoutePipelineConnected: true,
        devnetGuardProgramIdConfigured: Boolean(process.env.APEXCO_PROFIT_GUARD_PROGRAM_ID),
        publicWalletAddressConfigured: Boolean(process.env.SOLANA_WALLET_ADDRESS),
        paperLedgerScope,
        paperLedgerPersistenceReady,
        paperTradingLedger: paperTrader.exportState(),
        legacyScannerEnabled: false,
        cexEnabled: false,
        pid: process.pid,
        hostname: os.hostname(),
        scanIntervalMs: config.scanIntervalMs,
        autoTrade: false,
        cexAutoTrade: false,
        scannerRunning: false,
        discoveryRunning: !state.discoveryPaused,
        snapshot: { solanaPoolDiscovery: poolDiscovery },
        atomicSimulation: {
          enabled: process.env.SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED === '1',
          workerConnected: true,
          lastResult: lastAtomicSimulation,
        },
        paperTrading: {
          ...paperTrader.summary(),
          enabled: paperLedgerActive,
          mode: 'devnet_simulation_only',
          status: paperLedgerActive ? 'active' : 'blocked',
          reason: paperLedgerActive ? null : (process.env.SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED !== '1'
            ? 'Devnet simulation is disabled; any previously persisted paper history is preserved.'
            : (paperLedgerPersistenceReady
              ? 'Waiting for the first qualifying verified live-program Devnet simulation.'
              : 'Durable paper-ledger storage could not be restored; trade recording and progression remain disabled.')),
        },
        ...extra,
      },
      updated_at: now,
    };
    await supabase('apexco_worker_status?on_conflict=worker_id', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row),
    });
    // Only advertise a fresh heartbeat after Supabase confirms the write.
    state.lastHeartbeatAt = now;
  };

  const currentTierQuoteInputLamports = () => {
    const override = String(process.env.SOLANA_DEVNET_QUOTE_INPUT_LAMPORTS || '').split(',')[0].trim();
    if (override) return override;
    const price = Number(process.env.SOLANA_DEVNET_SOL_PRICE_USD);
    if (!Number.isFinite(price) || price <= 0) return '';
    const tierUsd = Number(paperTrader.summary().paperTier.currentNotionalUsd) || 20;
    const lamports = Math.round(tierUsd / price * 1_000_000_000);
    return Number.isSafeInteger(lamports) && lamports > 0 ? String(lamports) : '';
  };

  const simulateBestPumpSwapRoute = async (discovery) => {
    if (process.env.SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED !== '1') return;
    if (atomicSimulationBusy || state.stopping) return;
    atomicSimulationBusy = true;
    let simulationAttempted = false;
    try {
      const rpcUrl = process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com';
      const guardProgramId = String(process.env.APEXCO_PROFIT_GUARD_PROGRAM_ID || '').trim();
      const walletAddress = String(process.env.SOLANA_WALLET_ADDRESS || '').trim();
      const amountInLamports = currentTierQuoteInputLamports();
      const minimumNetProfitLamports = String(process.env.SOLANA_DEVNET_MIN_NET_PROFIT_LAMPORTS || '').trim();
      const solPriceUsd = Number(process.env.SOLANA_DEVNET_SOL_PRICE_USD);
      if (!guardProgramId || !walletAddress || !amountInLamports || !minimumNetProfitLamports
        || !Number.isFinite(solPriceUsd) || solPriceUsd <= 0) {
        lastAtomicSimulation = {
          status: 'blocked',
          reason: 'Set the deployed APEXCO Devnet program ID, public wallet address, minimum net-profit floor and SOL/USD reference price. A raw-lamport quote override is optional; otherwise the current paper tier determines it.',
        };
        return;
      }
      const networkFeeBudgetLamports = String(process.env.SOLANA_DEVNET_NETWORK_FEE_BUDGET_LAMPORTS || '10000');
      const priorityFeeBudgetLamports = String(process.env.SOLANA_DEVNET_PRIORITY_FEE_BUDGET_LAMPORTS || '0');
      const computeUnitPriceMicroLamports = String(process.env.SOLANA_DEVNET_PRIORITY_FEE_MICROLAMPORTS || '0');
      const requiredQuoteProfit = BigInt(minimumNetProfitLamports)
        + BigInt(networkFeeBudgetLamports) + BigInt(priorityFeeBudgetLamports);
      const quoteRow = (discovery.pumpSwapQuotes || []).find((entry) =>
        String(entry.quote?.amountInLamports) === amountInLamports
        && BigInt(entry.quote?.netProfitLamports || '0') >= requiredQuoteProfit);
      if (!quoteRow) {
        lastAtomicSimulation = { status: 'no_qualifying_quote', reason: 'No PumpSwap two-pool quote meets the configured raw-lamport profit floor.' };
        return;
      }
      const route = (discovery.routeCandidates || []).find((entry) => entry.id === quoteRow.routeId);
      if (!route) throw new Error('quoted_route_candidate_not_found');
      const actualSizeUsd = Number(BigInt(amountInLamports)) / 1_000_000_000 * solPriceUsd;
      const tierUsd = Number(paperTrader.summary().paperTier.currentNotionalUsd) || 20;
      if (!Number.isFinite(actualSizeUsd) || actualSizeUsd < 20 || actualSizeUsd > 100 || Math.abs(actualSizeUsd - tierUsd) > 0.01) {
        lastAtomicSimulation = { status: 'blocked', reason: 'Simulation notional must match the current $20/$50/$100 paper tier within one cent.', actualSizeUsd, requiredTierUsd: tierUsd };
        return;
      }
      // Book the exact current tier; PaperTrader independently verifies that
      // the raw lamport amount represents that tier within a one-cent tolerance.
      const sizeUsd = tierUsd;
      simulationAttempted = true;
      const { Connection } = await import('@solana/web3.js');
      const connection = new Connection(rpcUrl, 'confirmed');
      const minimumIntermediateOut = quoteRow.quote.minimumIntermediateOut;
      const minimumReturn = quoteRow.quote.minimumReturn;
      const routeContext = {
        ...route,
        sizeUsd,
        solPriceUsd,
        ageSec: Math.max(0, (Date.now() - Date.parse(discovery.discoveredAt)) / 1000),
      };
      const built = await buildUnsignedPumpSwapRoundTrip({
        connection,
        payerPublicKey: walletAddress,
        guardProgramId,
        route: routeContext,
        amountInLamports,
        minimumIntermediateOut,
        minimumReturn,
        minimumNetProfitLamports,
        networkFeeBudgetLamports,
        priorityFeeBudgetLamports,
        computeUnitLimit: Number(process.env.SOLANA_DEVNET_COMPUTE_UNIT_LIMIT || 1_200_000),
        computeUnitPriceMicroLamports,
        jitoTipBudgetLamports: 0,
      });
      const simulation = await simulateDevnetAtomicRoute({ ...built, rpcUrl });
      if (!paperLedgerPersistenceReady) {
        lastAtomicSimulation = {
          status: 'verified_simulation_not_counted', routeId: route.id, poolA: built.poolA, poolB: built.poolB,
          sizeUsd, actualSizeUsd, simulation, transactionSigned: false, transactionSubmitted: false, paperLedgerRecorded: false,
          reason: 'Simulation verified, but durable paper-ledger storage is unavailable; no tier progress was recorded.',
        };
        return;
      }
      const previousLedgerState = paperTrader.exportState();
      const paperRow = {
        pair: 'SOL/' + route.mintIntermediate,
        buyVenue: 'PumpSwap', sellVenue: 'PumpSwap',
        chain: 'solana', network: 'devnet', atomicRoute: true,
        mintIn: route.mintIn, mintIntermediate: route.mintIntermediate, mintOut: route.mintOut,
        ageSec: routeContext.ageSec, sizeUsd,
        legA: { ...route.legA, poolAddress: built.poolA, programId: built.pumpSwapProgramId },
        legB: { ...route.legB, poolAddress: built.poolB, programId: built.pumpSwapProgramId },
        devnetSimulation: simulation,
      };
      const ledgerResult = paperTrader.runCycle([paperRow]);
      paperLedgerActive = paperTrader.summary().tradesRecorded > 0;
      lastAtomicSimulation = {
        status: ledgerResult.accepted ? 'paper_simulation_recorded' : 'verified_simulation_not_counted',
        routeId: route.id, poolA: built.poolA, poolB: built.poolB, sizeUsd, actualSizeUsd, simulation,
        paperLedgerRecorded: ledgerResult.accepted === true,
        paperLedgerReason: ledgerResult.reason || null,
        paperLedgerSummary: paperTrader.summary(),
        transactionSigned: false, transactionSubmitted: false,
        reason: ledgerResult.accepted
          ? 'Verified Devnet simulation durably recorded as a paper outcome; no transaction was sent.'
          : 'Simulation verified but did not qualify for paper-tier progression.',
      };
      try {
        await writeStatus();
      } catch (persistError) {
        paperTrader = new PaperTrader({ workerId, ledgerId: paperLedgerScope, state: previousLedgerState });
        paperLedgerActive = paperTrader.summary().tradesRecorded > 0;
        lastAtomicSimulation = {
          status: 'ledger_persistence_failed', routeId: route.id, poolA: built.poolA, poolB: built.poolB,
          sizeUsd, actualSizeUsd, simulation, paperLedgerRecorded: false, transactionSigned: false, transactionSubmitted: false,
          reason: 'Supabase did not confirm paper-ledger persistence; in-memory tier progress was rolled back.',
          persistenceError: String(persistError?.message || persistError).slice(0, 240),
        };
      }
    } catch (error) {
      const failureReason = String(error?.message || error).slice(0, 500);
      lastAtomicSimulation = {
        status: 'simulation_rejected', reason: failureReason,
        transactionSigned: false, transactionSubmitted: false,
      };
      if (simulationAttempted && paperLedgerPersistenceReady) {
        const previousLedgerState = paperTrader.exportState();
        paperTrader.recordFailedSimulation('devnet_simulation_failed');
        paperLedgerActive = paperTrader.summary().tradesRecorded > 0;
        try {
          await writeStatus();
          lastAtomicSimulation.progressionReset = true;
        } catch (persistError) {
          paperTrader = new PaperTrader({ workerId, ledgerId: paperLedgerScope, state: previousLedgerState });
          paperLedgerActive = paperTrader.summary().tradesRecorded > 0;
          lastAtomicSimulation = {
            status: 'simulation_rejected_ledger_persistence_failed', reason: failureReason,
            persistenceError: String(persistError?.message || persistError).slice(0, 240),
            transactionSigned: false, transactionSubmitted: false, progressionReset: false,
          };
        }
      }
    } finally {
      atomicSimulationBusy = false;
    }
  };

  const refreshPoolDiscovery = async ({ force = false } = {}) => {
    if (poolDiscoveryBusy || state.stopping || (state.discoveryPaused && !force)) return;
    poolDiscoveryBusy = true;
    try {
      const result = await scanDevnetPools({
        rpcUrl: process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
        maxPoolsPerProtocol: 25,
        // When simulation is enabled, quote exactly the current $20/$50/$100 tier.
        // Otherwise preserve the optional raw-lamport discovery probe.
        quoteInputLamports: process.env.SOLANA_DEVNET_ATOMIC_SIMULATION_ENABLED === '1'
          ? (currentTierQuoteInputLamports() || null)
          : (process.env.SOLANA_DEVNET_QUOTE_INPUT_LAMPORTS || null),
      });
      poolDiscovery = {
        ...result,
        status: result.errors.length ? (result.pools.length ? 'partial' : 'error') : 'complete',
        poolCount: result.pools.length,
        errorCount: result.errors.length,
      };
      state.lastScanAt = result.discoveredAt || new Date().toISOString();
      state.lastScanOk = result.errors.length === 0;
      const clmmQuoteInput = currentTierQuoteInputLamports();
      if (clmmQuoteInput) {
        try {
          lastRaydiumClmmQuoteStatus = await quoteRaydiumClmmDiscovery({
            discovery: result,
            amountInLamports: clmmQuoteInput,
            rpcUrl: process.env.SOLANA_DEVNET_RPC_URL || 'https://api.devnet.solana.com',
            maxRoutes: 10,
          });
        } catch (quoteError) {
          lastRaydiumClmmQuoteStatus = {
            status: 'quote_error', quoteCount: 0, candidateCount: 0,
            errors: [{ reason: String(quoteError?.message || quoteError).slice(0, 220) }],
          };
        }
      } else {
        lastRaydiumClmmQuoteStatus = {
          status: 'blocked_amount_input_missing', quoteCount: 0, candidateCount: 0,
          errors: [{ reason: 'Configure SOL/USD or SOLANA_DEVNET_QUOTE_INPUT_LAMPORTS to run exact-input CLMM quote diagnostics.' }],
        };
      }
      await simulateBestPumpSwapRoute(result);
      state.lastError = result.errors.length ? String(result.errors[0]?.reason || 'partial Devnet discovery').slice(0, 900) : null;
    } catch (error) {
      poolDiscovery = {
        status: 'error',
        chain: 'solana',
        network: 'devnet',
        pools: [],
        errors: [{ reason: String(error?.message || error).slice(0, 240) }],
        executableRoutes: [],
        executableRouteCount: 0,
        reason: 'Devnet pool discovery failed; no candidate is treated as executable.',
      };
    } finally {
      poolDiscoveryBusy = false;
      try { await writeStatus(); }
      catch (error) { console.error('[worker] pool discovery status publish failed:', String(error?.message || error).slice(0, 200)); }
    }
  };

  let heartbeatBusy = false;
  const heartbeat = async () => {
    if (heartbeatBusy || state.stopping) return;
    heartbeatBusy = true;
    try {
      await writeStatus();
    } catch (error) {
      state.lastError = String(error?.message || error).slice(0, 900);
      console.error('[worker] heartbeat failed:', state.lastError);
    } finally {
      heartbeatBusy = false;
    }
  };

  const processCommand = async (command) => {
    let result = { accepted: true };
    const renewTimer = setInterval(() => {
      const leaseUntil = new Date(Date.now() + 90000).toISOString();
      void supabase('apexco_commands?id=eq.' + encodeURIComponent(command.id)
        + '&locked_by=eq.' + encodeURIComponent(workerId) + '&status=eq.processing', {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ locked_until: leaseUntil, updated_at: new Date().toISOString() }),
      }).catch((error) => console.error('[worker] command lease renewal failed:', String(error?.message || error).slice(0, 240)));
    }, 25000);
    try {
      switch (command.command) {
        case 'scan_once':
          await refreshPoolDiscovery({ force: true });
          result = { accepted: true, discovery: poolDiscovery.status, executableRoutes: 0 };
          break;
        case 'resume_scanner':
          state.discoveryPaused = false;
          await refreshPoolDiscovery();
          result = { running: true, discovery: poolDiscovery.status, executableRoutes: 0 };
          break;
        case 'paper_cycle':
          throw new Error('Paper ledger recording remains blocked until a live-program Devnet simulation succeeds and the verified simulation ledger is durably persisted. No transaction is signed or submitted.');
        case 'pause_scanner':
          state.discoveryPaused = true;
          result = { running: false, legacyScannerEnabled: false, discoveryPaused: true };
          break;
        case 'refresh_status':
          result = {
            type: 'solana_only_status',
            readOnly: true,
            legacyScannerEnabled: false,
            cexEnabled: false,
            devnetRoutePipelineReady: false,
            paperTrading: {
              ...paperTrader.summary(),
              enabled: false,
              mode: 'devnet_pipeline_pending',
              status: 'blocked',
              reason: 'The unsigned builder and RPC verifier are connected but opt-in. A deployed APEXCO Devnet program and successful live PumpSwap simulation are still required; paper ledger persistence remains disabled.',
            },
          };
          break;
        default:
          throw new Error('Unsupported command: ' + command.command);
      }
      await supabase('rpc/apexco_finish_command', {
        method: 'POST',
        body: JSON.stringify({
          p_command_id: command.id,
          p_worker_id: workerId,
          p_success: true,
          p_result: result,
          p_error: null,
        }),
      });
      console.log('[worker] command completed:', command.command, command.id);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 900);
      await supabase('rpc/apexco_finish_command', {
        method: 'POST',
        body: JSON.stringify({
          p_command_id: command.id,
          p_worker_id: workerId,
          p_success: false,
          p_result: null,
          p_error: message,
        }),
      });
      console.error('[worker] command failed:', command.command, message);
    } finally {
      clearInterval(renewTimer);
    }
  };

  let pollBusy = false;
  const pollCommands = async () => {
    if (pollBusy || state.stopping) return;
    pollBusy = true;
    try {
      const claimed = await supabase('rpc/apexco_claim_command', {
        method: 'POST',
        body: JSON.stringify({ p_worker_id: workerId }),
      });
      if (Array.isArray(claimed) && claimed.length) await processCommand(claimed[0]);
    } catch (error) {
      state.lastError = String(error?.message || error).slice(0, 900);
      console.error('[worker] command poll failed:', state.lastError);
    } finally {
      pollBusy = false;
    }
  };

  const heartbeatTimer = setInterval(() => { void heartbeat(); }, HEARTBEAT_MS);
  const pollTimer = setInterval(() => { void pollCommands(); }, POLL_MS);
  const poolDiscoveryTimer = setInterval(() => { void refreshPoolDiscovery(); }, POOL_DISCOVERY_INTERVAL_MS);
  const shutdown = async (signal) => {
    if (state.stopping) return;
    state.stopping = true;
    state.state = 'stopping';
    console.log('[worker] received ' + signal + '; shutting down');
    clearInterval(heartbeatTimer);
    clearInterval(pollTimer);
    clearInterval(poolDiscoveryTimer);
    try { await writeStatus({ shutdownSignal: signal }); } catch (error) {
      console.error('[worker] final heartbeat failed:', String(error?.message || error).slice(0, 300));
    }
    health.close();
    state.state = 'stopped';
    try { await writeStatus({ shutdownSignal: signal }); } catch {}
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

  try {
    await writeStatus();
    state.state = 'running';
    await writeStatus();
    console.log('[worker] Supabase monitor channel connected; legacy scanner remains stopped');
    console.log('[worker] read-only Solana Devnet pool discovery enabled; PumpSwap quote input configured:', Boolean(process.env.SOLANA_DEVNET_QUOTE_INPUT_LAMPORTS), '; executable routes remain disabled');
    void refreshPoolDiscovery();
    await pollCommands();
  } catch (error) {
    state.state = 'error';
    state.lastError = String(error?.message || error).slice(0, 900);
    try { await writeStatus(); } catch {}
    clearInterval(heartbeatTimer);
    clearInterval(pollTimer);
    clearInterval(poolDiscoveryTimer);
    health.close();
    throw error;
  }
}
