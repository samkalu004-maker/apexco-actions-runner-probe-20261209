import test from "node:test";
import assert from "node:assert/strict";
import { evaluatePersistedOpportunityRisk } from "../src/agents/risk-management.js";
import { sha256Evidence } from "../src/agents/evidence-hash.js";
import { processAgentJob } from "../src/agents/agent-worker.js";

const A = "So11111111111111111111111111111111111111112";
const B = "11111111111111111111111111111111";
const RAW = "100000000";
const NOW = Date.parse("2026-11-15T19:00:00.000Z");
function setup({ roundTripOutAmount = "100300000", rawInputAmount = RAW, amountUsd = 50 } = {}) {
  const saved = [];
  const store = {
    async getOpportunityForRisk() {
      return {
        opportunity_id: "opp-risk",
        status: "detected",
        details: {
          baseMint: A, quoteMint: B,
          observedAt: new Date(NOW - 1000).toISOString(),
          buyLiquidityUsd: 50000, sellLiquidityUsd: 45000, grossBps: 250,
        },
      };
    },
    async getEvidenceForOpportunity() {
      const route = {
        id: "route-evidence",
        agent_id: "route-verification",
        evidence_type: "route_verified",
        source_ref: "jupiter_swap_v2_build",
        details: {
          inputMint: A, outputMint: B, expiresAt: new Date(NOW + 29_000).toISOString(),
          rawInputAmount, roundTripOutAmount, amountUsd,
        },
        observed_at: new Date(NOW - 500).toISOString(),
      };
      route.content_hash = sha256Evidence(route);
      return [route];
    },
    async recordEvidence(row) { saved.push(row); return [{ id: "risk-evidence" }]; },
  };
  return { store, saved };
}
const riskPayload = { opportunityId: "opp-risk", amountUsd: 50, rawAmount: RAW };

test("risk gate persists a bounded attestation only for a profitable exact-size round trip", async () => {
  const { store, saved } = setup();
  const result = await evaluatePersistedOpportunityRisk({
    payload: riskPayload, store, clock: () => NOW,
  });
  assert.equal(result.status, "risk_passed");
  assert.equal(result.riskPassed, true);
  assert.equal(result.simulationPassed, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(saved[0].agent_id, "risk-management");
  assert.equal(saved[0].evidence_type, "risk_passed");
  assert.equal(saved[0].details.roundTripBps, 30);
  assert.match(saved[0].content_hash, /^[a-f0-9]{64}$/);
});

test("risk gate rejects loss-making, undersized-buffer, missing and mismatched route evidence", async () => {
  const loss = setup({ roundTripOutAmount: "99999999" });
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: riskPayload, store: loss.store, clock: () => NOW,
  }), /not profitable/);
  const thin = setup({ roundTripOutAmount: "100100000" });
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: riskPayload, store: thin.store, clock: () => NOW,
  }), /not profitable/);
  const wrongAmount = setup({ rawInputAmount: "99999999" });
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: riskPayload, store: wrongAmount.store, clock: () => NOW,
  }), /exact trade size/);
  const wrongUsd = setup({ amountUsd: 25 });
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: riskPayload, store: wrongUsd.store, clock: () => NOW,
  }), /exact trade size/);
  const missing = setup();
  missing.store.getEvidenceForOpportunity = async () => [];
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: riskPayload, store: missing.store, clock: () => NOW,
  }), /fresh route verification/);
});

test("risk gate rejects oversized and stale opportunities", async () => {
  const { store } = setup();
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: { ...riskPayload, amountUsd: 50.01 }, store, clock: () => NOW,
  }), /at most \$50/);
  const stale = setup();
  stale.store.getOpportunityForRisk = async () => ({
    status: "detected",
    details: { observedAt: new Date(NOW - 61_000).toISOString(), buyLiquidityUsd: 50000, sellLiquidityUsd: 50000, grossBps: 200, baseMint: A, quoteMint: B },
  });
  await assert.rejects(() => evaluatePersistedOpportunityRisk({
    payload: { ...riskPayload, amountUsd: 10 }, store: stale.store, clock: () => NOW,
  }), /stale/);
});

test("risk.evaluate queue job delegates to exact-size persisted risk gate", async () => {
  const { store, saved } = setup();
  const now = Date.now();
  const opportunity = await store.getOpportunityForRisk("opp-risk");
  opportunity.details.observedAt = new Date(now - 1000).toISOString();
  store.getOpportunityForRisk = async () => opportunity;
  const routeRows = await store.getEvidenceForOpportunity("opp-risk");
  routeRows[0].observed_at = new Date(now - 500).toISOString();
  routeRows[0].details.expiresAt = new Date(now + 29_000).toISOString();
  routeRows[0].content_hash = sha256Evidence(routeRows[0]);
  store.getEvidenceForOpportunity = async () => routeRows;
  const result = await processAgentJob(
    { id: "job-risk", job_type: "risk.evaluate", payload: { ...riskPayload, amountUsd: 50 } },
    { store },
  );
  assert.equal(result.riskPassed, true);
  assert.equal(saved.length, 1);
});
