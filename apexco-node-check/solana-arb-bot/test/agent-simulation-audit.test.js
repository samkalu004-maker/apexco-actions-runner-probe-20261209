import test from "node:test";
import assert from "node:assert/strict";
import { sha256Evidence, verifyEvidenceHash } from "../src/agents/evidence-hash.js";
import { simulatePersistedOpportunity } from "../src/agents/execution-simulation.js";
import { auditOpportunityEvidence } from "../src/agents/evidence-audit.js";
import { processAgentJob } from "../src/agents/agent-worker.js";
import { ApexcoAgentOrchestrator } from "../src/agents/orchestrator.js";
import bs58 from "../src/bs58.js";

const A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const B = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const NOW = Date.now();
function evidence(agent, type, details) {
  const row = { opportunity_id: "opp-audit", agent_id: agent, evidence_type: type, source_ref: "test", observed_at: new Date(NOW - 500).toISOString(), details };
  row.content_hash = sha256Evidence(row);
  return row;
}
function fixture() {
  const rows = [
    evidence("route-verification", "route_verified", { inputMint: A, outputMint: B, rawInputAmount: "1000000", expiresAt: new Date(NOW + 29_500).toISOString() }),
    evidence("risk-management", "risk_passed", { inputMint: A, outputMint: B, routeEvidenceId: "route-1", amountUsd: 25 }),
  ];
  rows[0].id = "route-1";
  rows[1].id = "risk-1";
  return rows;
}

test("canonical evidence hashes survive JSON key reordering and exclude DB ids", () => {
  const row = evidence("route-verification", "route_verified", { z: 1, a: { y: 2, b: 3 } });
  assert.equal(verifyEvidenceHash({ id: "db-generated", ...row, details: { a: { b: 3, y: 2 }, z: 1 } }), true);
  assert.equal(verifyEvidenceHash({ ...row, details: { ...row.details, z: 2 } }), false);
});

test("simulation agent fails closed when persisted route and risk prerequisites are absent", async () => {
  const store = {
    async getEvidenceForOpportunity() { return []; },
    async recordEvidence() { throw new Error("must not create simulation evidence"); },
  };
  const result = await simulatePersistedOpportunity({ payload: { opportunityId: "opp-audit" }, store });
  assert.equal(result.status, "blocked_invalid_or_stale_prerequisites");
  assert.equal(result.prerequisitesVerified, false);
  assert.equal(result.simulationPerformed, false);
  assert.equal(result.simulationPassed, false);
  assert.equal(result.simulationEvidenceCreated, false);

});

test("independent auditor validates persisted hashes, freshness and pair; blocks missing simulation", async () => {
  const saved = [];
  const rows = fixture();
  const store = { async getEvidenceForOpportunity() { return rows; }, async recordEvidence(row) { saved.push(row); return [{ id: "audit-1" }]; } };
  const result = await auditOpportunityEvidence({ payload: { opportunityId: "opp-audit" }, store, clock: () => NOW });
  assert.equal(result.status, "audit_blocked");
  assert.equal(result.auditPassed, false);
  assert.equal(result.checks.routeHashValid, true);
  assert.equal(result.checks.riskHashValid, true);
  assert.equal(result.checks.sameMintPair, true);
  assert.equal(result.checks.simulationPresent, false);
  assert.equal(saved[0].evidence_type, "evidence_audited");
  assert.equal(verifyEvidenceHash(saved[0]), true);
});

test("auditor detects tampered evidence and queue routes both new agent jobs", async () => {
  const rows = fixture();
  rows[0].details.outputMint = A;
  const saved = [];
  const store = { async getEvidenceForOpportunity() { return rows; }, async recordEvidence(row) { saved.push(row); return [{ id: "audit-2" }]; }, async recordRun(row) { saved.push(row); } };
  const audit = await processAgentJob({ job_type: "evidence.audit", payload: { opportunityId: "opp-audit" } }, { store });
  assert.equal(audit.auditPassed, false);
  const sim = await processAgentJob({ job_type: "execution.simulate", payload: { opportunityId: "opp-audit" } }, { store });
  assert.equal(sim.simulationPassed, false);
  assert.equal(sim.executionAuthorized, false);
});

test("unsigned atomic simulation flows through independent audit to a manual-only proposal", async () => {
  const rows = fixture();
  const savedRuns = [];
  const savedProposals = [];
  const store = {
    async getEvidenceForOpportunity() { return rows; },
    async recordEvidence(row) { const id = "sim-audit-" + (rows.length + 1); rows.push({ ...row, id }); return [{ id }]; },
    async recordOpportunity(row) { return [row]; },
    async createProposal(row) { savedProposals.push(row); return [{ id: "proposal-atomic-1" }]; },
  };
  const payer = bs58.encode(new Uint8Array(32).fill(9));
  const program = bs58.encode(new Uint8Array(32).fill(8));
  const account = bs58.encode(new Uint8Array(32).fill(7));
  const jupiterClient = {
    async build({ inputMint, outputMint, amount }) {
      const firstLeg = inputMint === A;
      return {
        inputMint, outputMint, inAmount: String(amount),
        outAmount: firstLeg ? "2000000" : "990000",
        routePlan: [{ swapInfo: { label: firstLeg ? "first" : "return" } }],
        transactionVersion: 0,
        computeBudgetInstructions: [],
        setupInstructions: [],
        swapInstruction: { programId: program, accounts: [{ pubkey: payer, isSigner: true, isWritable: true }, { pubkey: account, isSigner: false, isWritable: true }], data: "AQID" },
        cleanupInstruction: null,
        otherInstructions: [],
        tipInstruction: null,
        addressesByLookupTableAddress: {},
        blockhashWithMetadata: { blockhash: [...bs58.decode(bs58.encode(new Uint8Array(32).fill(4)))], lastValidBlockHeight: 999 },
      };
    },
  };
  const fetchImpl = async (_url, options) => {
    const request = JSON.parse(options.body);
    let result;
    if (request.method === "getSlot") result = 700;
    else if (request.method === "getLatestBlockhash") result = { value: { blockhash: bs58.encode(new Uint8Array(32).fill(4)), lastValidBlockHeight: 999 } };
    else if (request.method === "simulateTransaction") {
      assert.equal(request.params[1].sigVerify, false);
      result = { context: { slot: 700 }, value: { err: null, logs: ["atomic swap simulation succeeded"], unitsConsumed: 180000 } };
    } else throw new Error("Unexpected RPC method " + request.method);
    return { ok: true, async json() { return { result }; } };
  };
  const env = { APEXCO_AGENT_SIMULATION_PUBLIC_KEY: payer, SOLANA_RPC_URL: "https://rpc.example.invalid" };
  const simulated = await simulatePersistedOpportunity({
    payload: { opportunityId: "opp-audit" }, store, env, fetchImpl, client: jupiterClient, clock: () => NOW,
  });
  assert.equal(simulated.status, "atomic_simulation_passed");
  assert.equal(simulated.simulationPassed, true);
  assert.equal(simulated.executionAuthorized, false);
  const simulationEvidence = rows.find((row) => row.evidence_type === "simulation_passed");
  assert.equal(verifyEvidenceHash(simulationEvidence), true);
  assert.equal(simulationEvidence.details.simulatedUnsigned, true);

  const audit = await auditOpportunityEvidence({ payload: { opportunityId: "opp-audit" }, store, clock: () => NOW });
  assert.equal(audit.status, "audit_passed");
  assert.equal(audit.proposalEligible, true);

  const proposal = await processAgentJob({
    job_type: "trade.evaluate",
    payload: {
      opportunityId: "opp-audit",
      inputMint: A,
      outputMint: B,
      rawInputAmount: "1000000",
      slippageBps: 50,
      quoteHash: simulated.quoteHash,
      evidenceRef: "route-1",
      quoteExpiresAt: simulationEvidence.details.expiresAt,
      inputUsd: 50,
      quotedOutputUsd: 51.2,
      additionalCostsUsd: 0.3,
      route: { venues: ["Jupiter", "Jupiter"] },
    },
  }, {
    store,
    orchestrator: new ApexcoAgentOrchestrator({ requireSafeEnvironment: false, clock: () => NOW }),
  });
  assert.equal(proposal.status, "awaiting_manual_approval");
  assert.equal(proposal.approved, false);
  assert.equal(proposal.executionAttempted, false);
  assert.equal(savedProposals.length, 1);
  assert.equal(savedProposals[0].quoteHash, simulated.quoteHash);

});
