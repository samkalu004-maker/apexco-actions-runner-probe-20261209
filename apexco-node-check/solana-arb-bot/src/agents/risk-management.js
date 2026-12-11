import { sha256Evidence, verifyEvidenceHash } from "./evidence-hash.js";

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RAW_AMOUNT = /^[1-9][0-9]{0,39}$/;

/**
 * Conservative proposal risk policy. Inputs are joined to the persisted
 * discovery record and a fresh, exact-size, profitable route attestation.
 * Caller booleans are ignored.
 */
export async function evaluatePersistedOpportunityRisk({
  payload, store, clock = () => Date.now(),
  maxTradeUsd = 50, minPoolLiquidityUsd = 25_000, minGrossBps = 100,
  minRoundTripBps = 25,
} = {}) {
  if (!payload?.opportunityId || !store?.getOpportunityForRisk || !store?.getEvidenceForOpportunity || !store?.recordEvidence) {
    throw new TypeError("opportunity ID and evidence-capable persistence are required");
  }
  const amountUsd = Number(payload.amountUsd);
  if (!Number.isFinite(amountUsd) || amountUsd <= 0 || amountUsd > maxTradeUsd) {
    throw new Error("Risk gate rejected: trade size must be positive and at most $" + maxTradeUsd);
  }
  if (!RAW_AMOUNT.test(String(payload.rawAmount || ""))) {
    throw new Error("Risk gate rejected: exact raw route input amount is required");
  }
  if (!Number.isInteger(minRoundTripBps) || minRoundTripBps < 1 || minRoundTripBps > 500) {
    throw new TypeError("minRoundTripBps must be an integer between 1 and 500");
  }
  const opportunity = await store.getOpportunityForRisk(payload.opportunityId);
  if (!opportunity || !["detected", "quoted"].includes(opportunity.status)) {
    throw new Error("Risk gate rejected: persisted opportunity is missing or not eligible for review");
  }
  const details = opportunity.details || {};
  const observedAt = Date.parse(details.observedAt || "");
  const now = clock();
  if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt > 60_000) {
    throw new Error("Risk gate rejected: discovery evidence is missing or stale");
  }
  const buyLiquidity = Number(details.buyLiquidityUsd);
  const sellLiquidity = Number(details.sellLiquidityUsd);
  const grossBps = Number(details.grossBps);
  if (![buyLiquidity, sellLiquidity, grossBps].every(Number.isFinite)
    || buyLiquidity < minPoolLiquidityUsd || sellLiquidity < minPoolLiquidityUsd
    || grossBps < minGrossBps) {
    throw new Error("Risk gate rejected: liquidity or gross spread is below policy limits");
  }
  const inputMint = String(payload.inputMint || details.baseMint || "");
  const outputMint = String(payload.outputMint || details.quoteMint || "");
  if (!MINT.test(inputMint) || !MINT.test(outputMint) || inputMint === outputMint) {
    throw new Error("Risk gate rejected: opportunity mint pair is incomplete or invalid");
  }
  const evidenceRows = await store.getEvidenceForOpportunity(payload.opportunityId);
  const route = evidenceRows.find((row) => row.agent_id === "route-verification"
    && row.evidence_type === "route_verified"
    && verifyEvidenceHash(row)
    && Number.isFinite(Date.parse(row.details?.expiresAt || ""))
    && now < Date.parse(row.details.expiresAt)
    && Number.isFinite(Date.parse(row.observed_at))
    && now - Date.parse(row.observed_at) >= 0
    && now - Date.parse(row.observed_at) <= 30_000
    && row.details?.inputMint === inputMint
    && row.details?.outputMint === outputMint);
  if (!route) throw new Error("Risk gate rejected: a fresh route verification is required");

  const routeDetails = route.details || {};
  if (String(routeDetails.rawInputAmount || "") !== String(payload.rawAmount)
    || !Number.isFinite(Number(routeDetails.amountUsd))
    || Number(routeDetails.amountUsd) !== amountUsd) {
    throw new Error("Risk gate rejected: route quote does not match the exact trade size");
  }
  const rawInput = BigInt(String(payload.rawAmount));
  if (!RAW_AMOUNT.test(String(routeDetails.roundTripOutAmount || ""))) {
    throw new Error("Risk gate rejected: round-trip output amount is missing or invalid");
  }
  const roundTripOutput = BigInt(String(routeDetails.roundTripOutAmount));
  if (roundTripOutput <= rawInput
    || (roundTripOutput - rawInput) * 10_000n < rawInput * BigInt(minRoundTripBps)) {
    throw new Error("Risk gate rejected: exact-size round trip is not profitable above the minimum buffer");
  }
  const roundTripBps = Number((roundTripOutput - rawInput) * 10_000n / rawInput);
  const record = {
    opportunity_id: payload.opportunityId,
    agent_id: "risk-management",
    evidence_type: "risk_passed",
    source_ref: "apexco_conservative_risk_policy_v2",
    observed_at: new Date(now).toISOString(),
    details: {
      amountUsd,
      rawInputAmount: String(rawInput),
      roundTripOutAmount: String(roundTripOutput),
      roundTripBps,
      minRoundTripBps,
      maxTradeUsd,
      buyLiquidityUsd: buyLiquidity,
      sellLiquidityUsd: sellLiquidity,
      minPoolLiquidityUsd,
      grossBps,
      minGrossBps,
      routeEvidenceId: route.id,
      inputMint,
      outputMint,
      checks: ["persisted_opportunity", "fresh_discovery", "minimum_pool_liquidity", "minimum_gross_spread", "fresh_route_attestation", "exact_route_input_amount", "matching_trade_size", "positive_round_trip_buffer", "trade_size_cap"],
      simulationPerformed: false,
      executionAuthorized: false,
    },
  };
  record.content_hash = sha256Evidence(record);
  const rows = await store.recordEvidence(record);
  return {
    status: "risk_passed",
    opportunityId: payload.opportunityId,
    evidenceId: rows?.[0]?.id || null,
    evidenceHash: record.content_hash,
    riskPassed: true,
    routeVerified: true,
    simulationPassed: false,
    executionAuthorized: false,
  };
}
