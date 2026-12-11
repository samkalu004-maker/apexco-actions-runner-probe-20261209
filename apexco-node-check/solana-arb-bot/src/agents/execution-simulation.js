import { sha256Evidence, verifyEvidenceHash } from "./evidence-hash.js";
import { JupiterClient } from "../jupiter.js";
import { simulateAtomicRoundTrip } from "./atomic-transaction.js";

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RAW_AMOUNT = /^[1-9][0-9]{0,39}$/;
const validBuild = (build) => build
  && /^[1-9][0-9]*$/.test(String(build.inAmount || ""))
  && /^[1-9][0-9]*$/.test(String(build.outAmount || ""))
  && Array.isArray(build.routePlan) && build.routePlan.length > 0
  && build.swapInstruction && Number(build.transactionVersion) === 0;

/**
 * Builds both Jupiter swap-instruction sets into one unsigned v0 transaction,
 * then calls Solana simulateTransaction with sigVerify=false. It never signs,
 * sends, transfers, or authorizes execution.
 */
export async function simulatePersistedOpportunity({
  payload, store, env = process.env, fetchImpl = globalThis.fetch,
  clock = () => Date.now(), client = null,
} = {}) {
  if (!payload?.opportunityId || !store?.getEvidenceForOpportunity
    || !store?.recordEvidence) {
    throw new TypeError("opportunity ID and evidence-capable persistence are required");
  }
  const rows = await store.getEvidenceForOpportunity(payload.opportunityId);
  const route = rows.find((row) => row.agent_id === "route-verification" && row.evidence_type === "route_verified");
  const risk = rows.find((row) => row.agent_id === "risk-management" && row.evidence_type === "risk_passed");
  const now = clock();
  const routeAt = Date.parse(route?.observed_at || "");
  const riskAt = Date.parse(risk?.observed_at || "");
  const expiresAt = Date.parse(route?.details?.expiresAt || "");
  const inputMint = route?.details?.inputMint;
  const outputMint = route?.details?.outputMint;
  const rawAmount = String(route?.details?.rawInputAmount || "");
  const prerequisitesVerified = Boolean(
    verifyEvidenceHash(route) && verifyEvidenceHash(risk)
    && route.opportunity_id === payload.opportunityId && risk.opportunity_id === payload.opportunityId
    && Number.isFinite(routeAt) && now >= routeAt && now - routeAt <= 30_000
    && Number.isFinite(riskAt) && now >= riskAt && now - riskAt <= 60_000
    && Number.isFinite(expiresAt) && now < expiresAt
    && risk.details?.routeEvidenceId === route.id
    && risk.details?.inputMint === inputMint && risk.details?.outputMint === outputMint
    && MINT.test(String(inputMint || "")) && MINT.test(String(outputMint || "")) && inputMint !== outputMint
    && RAW_AMOUNT.test(rawAmount)
  );
  const startedAt = new Date(now).toISOString();
  let result;
  if (!prerequisitesVerified) {
    result = {
      status: "blocked_invalid_or_stale_prerequisites",
      opportunityId: payload.opportunityId,
      prerequisitesVerified: false,
      simulationPerformed: false,
      simulationPassed: false,
      simulationEvidenceCreated: false,
      executionAuthorized: false,
      reason: "Fresh, hash-valid route and risk evidence for the same opportunity, mint pair, and exact route ID are required.",
    };
  } else {
    try {
    const userPublicKey = String(env.APEXCO_AGENT_SIMULATION_PUBLIC_KEY || env.APEXCO_PHANTOM_PUBLIC_ADDRESS || "");
    if (!userPublicKey) throw new Error("A read-only simulation fee-payer public address is required");
    const rpcUrl = String(env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
    const jupiter = client || new JupiterClient({ apiKey: env.JUPITER_API_KEY || "", fetchImpl, maxPerMinute: 10 });
    const slippageBps = Number(route.details.slippageBps || 50);
    if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 300) {
      throw new Error("Persisted route slippage is outside the simulation policy");
    }
    const firstBuild = await jupiter.build({
      inputMint, outputMint, amount: rawAmount, taker: userPublicKey,
      slippageBps, wrapAndUnwrapSol: false, transactionVersion: "0",
    });
    if (!validBuild(firstBuild) || firstBuild.inputMint !== inputMint
      || firstBuild.outputMint !== outputMint || String(firstBuild.inAmount) !== rawAmount) {
      throw new Error("Fresh Jupiter V2 first-leg build does not match the persisted mint pair and exact raw input");
    }
    const secondBuild = await jupiter.build({
      inputMint: outputMint, outputMint: inputMint,
      amount: String(firstBuild.outAmount), taker: userPublicKey,
      slippageBps, wrapAndUnwrapSol: false, transactionVersion: "0",
    });
    if (!validBuild(secondBuild) || secondBuild.inputMint !== outputMint
      || secondBuild.outputMint !== inputMint || String(secondBuild.inAmount) !== String(firstBuild.outAmount)) {
      throw new Error("Fresh Jupiter V2 return-leg build does not match the exact first-leg output");
    }
    const simulation = await simulateAtomicRoundTrip({
      firstBuild, secondBuild, userPublicKey, rpcUrl, fetchImpl,
    });
    const completedAt = clock();
    const evidence = {
      opportunity_id: payload.opportunityId,
      agent_id: "execution-simulation",
      evidence_type: simulation.simulationPassed ? "simulation_passed" : "simulation_failed",
      source_ref: "solana_rpc_atomic_v0_simulate_transaction",
      observed_at: new Date(completedAt).toISOString(),
      details: {
        routeEvidenceId: route.id,
        riskEvidenceId: risk.id,
        inputMint,
        outputMint,
        rawInputAmount: rawAmount,
        firstLegOutAmount: String(firstBuild.outAmount),
        roundTripOutAmount: String(secondBuild.outAmount),
        slippageBps,
        simulationPerformed: true,
        simulationPassed: simulation.simulationPassed,
        simulatedUnsigned: true,
        transactionMessageHash: simulation.transactionMessageHash,
        simulationSlot: simulation.simulationSlot,
        unitsConsumed: simulation.unitsConsumed,
        transactionByteLength: simulation.transactionByteLength,
        staticAccountCount: simulation.staticAccountCount,
        loadedAccountCount: simulation.loadedAccountCount,
        requiredSignatures: simulation.requiredSignatures,
        computeUnitLimit: simulation.computeUnitLimit,
        computeUnitPriceMicroLamports: simulation.computeUnitPriceMicroLamports,
        estimatedPriorityFeeLamports: simulation.estimatedPriorityFeeLamports,
        maxLimitMessageHash: simulation.maxLimitMessageHash,
        maxLimitSimulationPassed: simulation.maxLimitSimulationPassed,
        lastValidBlockHeight: simulation.lastValidBlockHeight,
        simulationError: simulation.simulationError,
        logs: simulation.logs.slice(0, 80),
        blockhash: simulation.blockhash,
        expiresAt: new Date(completedAt + 15_000).toISOString(),
        executionAuthorized: false,
      },
    };
    evidence.details.quoteHash = sha256Evidence({
      opportunity_id: evidence.opportunity_id,
      agent_id: evidence.agent_id,
      evidence_type: "atomic_simulation_quote_commitment",
      source_ref: evidence.source_ref,
      observed_at: evidence.observed_at,
      details: {
        inputMint, outputMint, rawInputAmount: rawAmount,
        firstLegOutAmount: String(firstBuild.outAmount),
        roundTripOutAmount: String(secondBuild.outAmount),
        slippageBps, transactionMessageHash: simulation.transactionMessageHash,
      },
    });
    evidence.content_hash = sha256Evidence(evidence);
    const saved = await store.recordEvidence(evidence);
    result = {
      status: simulation.simulationPassed ? "atomic_simulation_passed" : "atomic_simulation_failed",
      opportunityId: payload.opportunityId,
      evidenceId: saved?.[0]?.id || null,
      evidenceHash: evidence.content_hash,
      quoteHash: evidence.details.quoteHash,
      transactionMessageHash: simulation.transactionMessageHash,
      roundTripInputAmount: rawAmount,
      roundTripOutputAmount: String(secondBuild.outAmount),
      simulationSlot: simulation.simulationSlot,
      unitsConsumed: simulation.unitsConsumed,
      simulationPerformed: true,
      simulationPassed: simulation.simulationPassed,
      simulationEvidenceCreated: true,
      executionAuthorized: false,
      reason: simulation.simulationPassed ? null : "Solana RPC reported an error while simulating the atomic round-trip transaction.",
    };
    } catch (error) {
      result = {
        status: "simulation_error",
        opportunityId: payload.opportunityId,
        prerequisitesVerified: true,
        simulationPerformed: false,
        simulationPassed: false,
        simulationEvidenceCreated: false,
        executionAuthorized: false,
        reason: String(error?.message || error).slice(0, 500),
      };
    }
  }
  return result;
}
