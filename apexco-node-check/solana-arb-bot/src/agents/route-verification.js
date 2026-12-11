import { sha256Evidence } from "./evidence-hash.js";
import { JupiterClient } from "../jupiter.js";

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RAW_AMOUNT = /^[1-9][0-9]{0,39}$/;

function validatePayload(payload) {
  if (!payload || typeof payload.opportunityId !== "string" || !payload.opportunityId.trim()) {
    throw new TypeError("opportunityId is required");
  }
  if (!MINT.test(String(payload.inputMint || "")) || !MINT.test(String(payload.outputMint || ""))
    || payload.inputMint === payload.outputMint) {
    throw new TypeError("two distinct valid Solana mint addresses are required");
  }
  if (!RAW_AMOUNT.test(String(payload.rawAmount || ""))) {
    throw new TypeError("rawAmount must be a positive integer string in base units");
  }
  const amountUsd = Number(payload.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    throw new TypeError("amountUsd must be a positive finite trade size");
  }
  const slippageBps = Number(payload.slippageBps ?? 50);
  if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 300) {
    throw new TypeError("slippageBps must be an integer between 1 and 300");
  }
  return { ...payload, rawAmount: String(payload.rawAmount), amountUsd, slippageBps };
}

const validBuild = (build, inputMint, outputMint, amount) => build
  && build.inputMint === inputMint && build.outputMint === outputMint
  && String(build.inAmount) === String(amount)
  && /^[1-9][0-9]*$/.test(String(build.outAmount || ""))
  && Array.isArray(build.routePlan) && build.routePlan.length > 0
  && build.swapInstruction && build.transactionVersion === 0;

function instructionCommitment(build, opportunityId, leg, observedAt) {
  return sha256Evidence({
    opportunity_id: opportunityId,
    agent_id: "route-verification",
    evidence_type: "jupiter_build_leg",
    source_ref: "jupiter_swap_v2_build",
    observed_at: observedAt,
    details: {
      inputMint: build.inputMint,
      outputMint: build.outputMint,
      inAmount: String(build.inAmount),
      outAmount: String(build.outAmount),
      computeBudgetInstructions: build.computeBudgetInstructions || [],
      setupInstructions: build.setupInstructions || [],
      swapInstruction: build.swapInstruction,
      cleanupInstruction: build.cleanupInstruction || null,
      otherInstructions: build.otherInstructions || [],
      addressesByLookupTableAddress: build.addressesByLookupTableAddress || {},
      leg,
    },
  });
}

/** V2 route verification: exact-size builds for both legs, never signs or submits. */
export async function verifyJupiterRoundTrip({
  payload, store, env = process.env, fetchImpl = globalThis.fetch,
  clock = () => Date.now(), client = null,
} = {}) {
  const input = validatePayload(payload);
  if (!store || typeof store.recordEvidence !== "function") throw new TypeError("evidence store is required");
  const taker = String(env.APEXCO_AGENT_SIMULATION_PUBLIC_KEY || env.APEXCO_PHANTOM_PUBLIC_ADDRESS || "");
  if (!MINT.test(taker)) throw new Error("A read-only simulation fee-payer public address is required for Jupiter Swap V2 builds");
  const jupiter = client || new JupiterClient({
    apiKey: env.JUPITER_API_KEY || "",
    fetchImpl,
    maxPerMinute: 10,
  });
  const observedAtMs = clock();
  const first = await jupiter.build({
    inputMint: input.inputMint,
    outputMint: input.outputMint,
    amount: input.rawAmount,
    taker,
    slippageBps: input.slippageBps,
    wrapAndUnwrapSol: false,
    transactionVersion: "0",
  });
  if (!validBuild(first, input.inputMint, input.outputMint, input.rawAmount)) {
    throw new Error("Jupiter Swap V2 did not return a valid first-leg build for the exact input");
  }
  const second = await jupiter.build({
    inputMint: input.outputMint,
    outputMint: input.inputMint,
    amount: String(first.outAmount),
    taker,
    slippageBps: input.slippageBps,
    wrapAndUnwrapSol: false,
    transactionVersion: "0",
  });
  if (!validBuild(second, input.outputMint, input.inputMint, String(first.outAmount))) {
    throw new Error("Jupiter Swap V2 did not return a valid return-leg build for the exact first-leg output");
  }
  const completedAtMs = clock();
  if (!Number.isFinite(observedAtMs) || !Number.isFinite(completedAtMs)
    || completedAtMs < observedAtMs || completedAtMs - observedAtMs > 20_000) {
    throw new Error("Jupiter V2 build sequence exceeded the freshness window");
  }
  const observedAt = new Date(completedAtMs).toISOString();
  const evidence = {
    opportunity_id: input.opportunityId,
    agent_id: "route-verification",
    evidence_type: "route_verified",
    source_ref: "jupiter_swap_v2_build",
    observed_at: observedAt,
    details: {
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      rawInputAmount: input.rawAmount,
      amountUsd: input.amountUsd,
      firstLegOutAmount: String(first.outAmount),
      roundTripOutAmount: String(second.outAmount),
      firstLegRouteCount: first.routePlan.length,
      secondLegRouteCount: second.routePlan.length,
      firstLegInstructionHash: instructionCommitment(first, input.opportunityId, "first", observedAt),
      secondLegInstructionHash: instructionCommitment(second, input.opportunityId, "return", observedAt),
      slippageBps: input.slippageBps,
      observedAt: new Date(observedAtMs).toISOString(),
      completedAt: observedAt,
      expiresAt: new Date(completedAtMs + 30_000).toISOString(),
      simulationPerformed: false,
      executableTransactionBuilt: false,
      executionAuthorized: false,
    },
  };
  evidence.content_hash = sha256Evidence(evidence);
  const rows = await store.recordEvidence(evidence);
  return {
    status: "quote_routes_verified",
    opportunityId: input.opportunityId,
    evidenceId: rows?.[0]?.id || null,
    evidenceHash: evidence.content_hash,
    roundTripInputAmount: input.rawAmount,
    roundTripOutputAmount: String(second.outAmount),
    routeVerified: true,
    riskPassed: false,
    simulationPassed: false,
    executableTransactionBuilt: false,
    executionAuthorized: false,
    observedAt: evidence.observed_at,
  };
}
