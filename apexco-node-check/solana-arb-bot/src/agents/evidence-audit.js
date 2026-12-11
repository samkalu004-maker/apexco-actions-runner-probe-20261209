import { sha256Evidence, verifyEvidenceHash } from "./evidence-hash.js";

/** Independently checks persisted evidence; never promotes missing simulation. */
export async function auditOpportunityEvidence({ payload, store, clock = () => Date.now() } = {}) {
  if (!payload?.opportunityId || !store?.getEvidenceForOpportunity || !store?.recordEvidence) {
    throw new TypeError("opportunity ID and evidence persistence are required");
  }
  const now = clock();
  const rows = await store.getEvidenceForOpportunity(payload.opportunityId);
  const pick = (agent, type) => rows.find((row) => row.agent_id === agent && row.evidence_type === type);
  const route = pick("route-verification", "route_verified");
  const risk = pick("risk-management", "risk_passed");
  const simulation = pick("execution-simulation", "simulation_passed");
  const checks = {
    routePresent: Boolean(route),
    routeHashValid: verifyEvidenceHash(route),
    routeFresh: Boolean(route && Number.isFinite(Date.parse(route.observed_at)) && now >= Date.parse(route.observed_at) && now - Date.parse(route.observed_at) <= 30_000),
    routeNotExpired: Boolean(route && Number.isFinite(Date.parse(route.details?.expiresAt || "")) && now < Date.parse(route.details.expiresAt)),
    riskPresent: Boolean(risk),
    riskHashValid: verifyEvidenceHash(risk),
    riskFresh: Boolean(risk && Number.isFinite(Date.parse(risk.observed_at)) && now >= Date.parse(risk.observed_at) && now - Date.parse(risk.observed_at) <= 60_000),
    sameOpportunity: Boolean(route && risk && route.opportunity_id === payload.opportunityId && risk.opportunity_id === payload.opportunityId),
    sameMintPair: Boolean(route && risk && route.details?.inputMint === risk.details?.inputMint && route.details?.outputMint === risk.details?.outputMint),
    simulationPresent: Boolean(simulation),
    simulationHashValid: verifyEvidenceHash(simulation),
    simulationFresh: Boolean(simulation && Number.isFinite(Date.parse(simulation.observed_at)) && now >= Date.parse(simulation.observed_at) && now - Date.parse(simulation.observed_at) <= 15_000),
    simulationNotExpired: Boolean(simulation && Number.isFinite(Date.parse(simulation.details?.expiresAt || "")) && now < Date.parse(simulation.details.expiresAt)),
    simulationPassed: Boolean(simulation?.details?.simulationPassed === true),
    simulationHashBound: Boolean(simulation && /^[a-f0-9]{64}$/i.test(String(simulation.details?.transactionMessageHash || "")) && /^[a-f0-9]{64}$/i.test(String(simulation.details?.quoteHash || ""))),
    simulationPerformed: Boolean(simulation?.details?.simulationPerformed === true),
    simulationSameMintPair: Boolean(route && simulation && route.details?.inputMint === simulation.details?.inputMint && route.details?.outputMint === simulation.details?.outputMint),
    simulationSameRawAmount: Boolean(route && simulation && String(route.details?.rawInputAmount) === String(simulation.details?.rawInputAmount)),
    simulationSameSlippage: Boolean(route && simulation && Number(route.details?.slippageBps || 50) === Number(simulation.details?.slippageBps)),
    simulationReferencesInputs: Boolean(route && risk && simulation && simulation.details?.routeEvidenceId === route.id && simulation.details?.riskEvidenceId === risk.id),
  };
  const passed = Object.entries(checks).filter(([key]) => key !== "simulationPresent" && key !== "simulationHashValid").every(([, value]) => value)
    && checks.simulationPresent && checks.simulationHashValid;
  const record = {
    opportunity_id: payload.opportunityId,
    agent_id: "evidence-audit",
    evidence_type: "evidence_audited",
    source_ref: "apexco_independent_evidence_audit_v1",
    observed_at: new Date(now).toISOString(),
    details: {
      checks,
      evidenceIds: { route: route?.id || null, risk: risk?.id || null, simulation: simulation?.id || null },
      auditPassed: passed,
      proposalEligible: passed,
      executionAuthorized: false,
    },
  };
  record.content_hash = sha256Evidence(record);
  const saved = await store.recordEvidence(record);
  return { status: passed ? "audit_passed" : "audit_blocked", opportunityId: payload.opportunityId, auditPassed: passed, proposalEligible: passed, executionAuthorized: false, checks, evidenceId: saved?.[0]?.id || null, evidenceHash: record.content_hash };
}
