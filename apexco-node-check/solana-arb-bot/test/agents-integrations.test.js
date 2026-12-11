import test from "node:test";
import assert from "node:assert/strict";
import { screenNewToken } from "../src/agents/token-screening.js";
import { evaluateFlashLoanFeasibility } from "../src/agents/flash-loan.js";
import { createSocialDraft } from "../src/agents/social-drafts.js";
import { readOnlyTreasurySnapshot } from "../src/agents/treasury-monitor.js";
import { SupabaseAgentStore } from "../src/agents/agent-store.js";
import { processAgentJob } from "../src/agents/agent-worker.js";
import { sha256Evidence } from "../src/agents/evidence-hash.js";
import { ApexcoAgentOrchestrator } from "../src/agents/orchestrator.js";

test("new-token screening fails closed on missing mint authority and sellability evidence", () => {
  const r = screenNewToken({ mint: "Mint1111111111111111111111111111111111111", poolAddress: "Pool", liquidityUsd: 100000 });
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.includes("mint_authority_not_revoked_or_unverified"));
  assert.ok(r.reasons.includes("sell_route_not_verified"));
  assert.equal(r.approvedForTrading, false);
});
test("fully screened token is only eligible for manual review", () => {
  const r = screenNewToken({ mint: "Mint1111111111111111111111111111111111111", poolAddress: "Pool", liquidityUsd: 100000, mintAuthority: null, freezeAuthority: null, topHolderConcentrationPct: 10, sellRouteVerified: true, buyRouteVerified: true, simulationPassed: true });
  assert.equal(r.status, "eligible_for_manual_review");
  assert.equal(r.approvedForTrading, false);
});
test("flash-loan feasibility rejects missing atomic repayment proof and never borrows", () => {
  const r = evaluateFlashLoanFeasibility({ protocol: "Example", protocolDocsRef: "official-docs", protocolSupportVerified: true, availableLiquidityUsd: 1000, requestedAmountUsd: 50, feeUsd: 0.1, atomicBorrowSwapRepayVerified: false, simulationPassed: true });
  assert.equal(r.status, "not_verified");
  assert.ok(r.reasons.includes("atomic_borrow_swap_repay_not_verified"));
  assert.equal(r.borrowingAttempted, false);
  assert.equal(r.signingAvailable, false);
});
test("social drafts require evidence for performance claims and remain unpublished", () => {
  assert.throws(() => createSocialDraft({ platform: "facebook", performanceMode: "realised", evidenceRefs: ["fake-ref"] }), /server-side evidence verifier/);
  assert.throws(() => createSocialDraft({ platform: "facebook", performanceMode: "simulated", evidenceRefs: ["fake-ref"] }), /server-side evidence verifier/);
  const draft = createSocialDraft({ platform: "tiktok", topic: "APEXCO update", facts: ["Scanner improvements"] });
  assert.equal(draft.status, "draft_pending_human_approval");
  assert.equal(draft.published, false);
  assert.equal(draft.publishingAvailable, false);
});
test("treasury monitor uses read-only RPC and aggregates SPL balances", async () => {
  const calls = [];
  const tokenAccount = (amount) => ({
    account: { data: { parsed: { info: { mint: "MintA", tokenAmount: { amount, decimals: 2 } } } } },
  });
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.method);
    const result = body.method === "getBalance"
      ? { context: { slot: 99 }, value: 123456789 }
      : { context: { slot: 99 }, value: [tokenAccount("100"), tokenAccount("25")] };
    return { ok: true, json: async () => ({ jsonrpc: "2.0", id: body.method, result }) };
  };
  const snapshot = await readOnlyTreasurySnapshot({ address: "11111111111111111111111111111111", fetchImpl });
  assert.deepEqual(calls.sort(), ["getBalance", "getTokenAccountsByOwner"].sort());
  assert.equal(snapshot.solLamports, "123456789");
  assert.equal(snapshot.tokens[0].rawAmount, "125");
  assert.equal(snapshot.signingAvailable, false);
});
test("agent store maps manual proposals and treasury snapshots to constrained DB columns", async () => {
  const calls = [];
  const store = new SupabaseAgentStore({ url: "https://example.supabase.co", serviceRoleKey: "server-only", fetchImpl: async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return { ok: true, text: async () => '[{"id":"row-1"}]' };
  }});
  await store.createProposal({ approved: false, status: "awaiting_manual_approval", executionAttempted: false, opportunityId: "opp-1", quoteHash: "a".repeat(64), amount: "50", route: { venue: "DEX" }, slippageBps: 50, expiresAt: "2030-01-01T00:00:00Z" });
  assert.equal(calls[0].body.opportunity_id, "opp-1");
  assert.equal(calls[0].body.execution_attempted, false);
  await store.recordTreasurySnapshot({ mode: "read_only", signingAvailable: false, transfersAvailable: false, address: "11111111111111111111111111111111", solLamports: "123", tokens: [], slot: 5 });
  assert.equal(calls[1].body.sol_lamports, "123");
  assert.equal(calls[1].body.mode, "read_only");
});
test("safe worker creates an unpublished draft; it has no publisher path", async () => {
  const saved = [];
  const store = { createSocialDraft: async (draft) => { saved.push(draft); return [{ id: "draft-1" }]; } };
  const result = await processAgentJob({ job_type: "social.draft", payload: { platform: "facebook", topic: "Launch" } }, { store, orchestrator: new ApexcoAgentOrchestrator({ requireSafeEnvironment: false }) });
  assert.equal(result.status, "draft_pending_human_approval");
  assert.equal(result.published, false);
  assert.equal(saved.length, 1);
});
test("unsupported jobs fail closed", async () => {
  await assert.rejects(() => processAgentJob({ job_type: "wallet.transfer", payload: {} }, { store: {}, orchestrator: new ApexcoAgentOrchestrator({ requireSafeEnvironment: false }) }), /Unsupported safe-mode/);
});

test("agent worker refuses to start unless explicitly enabled and safe switches are zero", async () => {
  const { runAgentWorker } = await import("../src/agents/agent-worker.js");
  const disabled = await runAgentWorker({ env: { AUTO_TRADE: "0", CEX_AUTO_TRADE: "0", TELEGRAM_COMMANDS: "0" }, shouldStop: () => true });
  assert.equal(disabled.status, "disabled");
  await assert.rejects(() => runAgentWorker({ env: { APEXCO_AGENT_CLUSTER_ENABLED: "1", AUTO_TRADE: "1", CEX_AUTO_TRADE: "0", TELEGRAM_COMMANDS: "0" } }), /AUTO_TRADE/);
});
test("trade.evaluate requires hash-valid route, risk, simulation and independent audit attestations", async () => {
  const now = Date.now();
  const observedAt = new Date(now - 5_000).toISOString();
  const makeEvidence = (id, agent_id, evidence_type, details = {}) => {
    const row = { id, opportunity_id: "opp-safe-1", agent_id, evidence_type, source_ref: id, observed_at: observedAt, details };
    row.content_hash = sha256Evidence(row);
    return row;
  };
  const evidence = [
    makeEvidence("route-1", "route-verification", "route_verified", { inputMint: "So11111111111111111111111111111111111111112", outputMint: "11111111111111111111111111111111", rawInputAmount: "1000000", expiresAt: new Date(now + 25_000).toISOString() }),
    makeEvidence("risk-1", "risk-management", "risk_passed", { inputMint: "So11111111111111111111111111111111111111112", outputMint: "11111111111111111111111111111111", routeEvidenceId: "route-1" }),
    makeEvidence("sim-1", "execution-simulation", "simulation_passed", { routeEvidenceId: "route-1", riskEvidenceId: "risk-1", inputMint: "So11111111111111111111111111111111111111112", outputMint: "11111111111111111111111111111111", rawInputAmount: "1000000", slippageBps: 50, simulationPerformed: true, simulationPassed: true, transactionMessageHash: "c".repeat(64), quoteHash: "b".repeat(64), expiresAt: new Date(now + 20_000).toISOString() }),
    makeEvidence("audit-1", "evidence-audit", "evidence_audited", { auditPassed: true, proposalEligible: true, evidenceIds: { route: "route-1", risk: "risk-1", simulation: "sim-1" } }),
  ];
  const saved = { opportunities: [], proposals: [] };
  const store = {
    getEvidenceForOpportunity: async () => evidence,
    recordOpportunity: async (row) => { saved.opportunities.push(row); return [row]; },
    createProposal: async (row) => { saved.proposals.push(row); return [{ id: "proposal-1" }]; },
  };
  const orchestrator = new ApexcoAgentOrchestrator({ requireSafeEnvironment: false, clock: () => now });
  const payload = {
    opportunityId: "opp-safe-1", routeVerified: false, riskPassed: false, simulationPassed: false,
    quoteHash: "b".repeat(64), inputMint: "So11111111111111111111111111111111111111112", outputMint: "11111111111111111111111111111111", rawInputAmount: "1000000", slippageBps: 50,
    quoteExpiresAt: new Date(now + 20_000).toISOString(), evidenceRef: "route-1",
    inputUsd: 50, quotedOutputUsd: 51.2, additionalCostsUsd: 0.3, route: { venues: ["dex-a", "dex-b"] },
  };
  const result = await processAgentJob({ job_type: "trade.evaluate", payload }, { store, orchestrator });
  assert.equal(result.status, "awaiting_manual_approval");
  assert.equal(result.approved, false);
  assert.equal(result.executionAttempted, false);
  assert.equal(saved.opportunities.length, 1);
  assert.equal(saved.proposals.length, 1);
  assert.equal(saved.proposals[0].quoteHash.length, 64);
});

test("trade.evaluate rejects caller-supplied success booleans without independent evidence", async () => {
  const store = { getEvidenceForOpportunity: async () => [] };
  const orchestrator = new ApexcoAgentOrchestrator({ requireSafeEnvironment: false });
  const result = await processAgentJob({ job_type: "trade.evaluate", payload: {
    opportunityId: "opp-forged", routeVerified: true, riskPassed: true, simulationPassed: true,
    quoteExpiresAt: new Date(Date.now() + 60_000).toISOString(), evidenceRef: "forged",
    inputUsd: 50, quotedOutputUsd: 60, additionalCostsUsd: 0,
  } }, { store, orchestrator });
  assert.equal(result.status, "rejected");
  assert.ok(result.reasons.includes("missing_or_stale_attestation:route-verification"));
  assert.ok(result.reasons.includes("evidence_reference_not_found"));
});


test("all executable safe-mode job types map to exactly one registered agent", async () => {
  const { AGENT_JOB_TYPES } = await import("../src/agents/agent-job-types.js");
  const { AGENT_REGISTRY } = await import("../src/agents/registry.js");
  const { JOB_AGENT_IDS } = await import("../src/agents/agent-worker.js");
  assert.deepEqual(Object.keys(JOB_AGENT_IDS).sort(), [...AGENT_JOB_TYPES].sort());
  const registered = new Set(AGENT_REGISTRY.map((agent) => agent.id));
  for (const agentId of Object.values(JOB_AGENT_IDS)) assert.ok(registered.has(agentId), "unregistered agent mapping: " + agentId);
  assert.equal(new Set(Object.values(JOB_AGENT_IDS)).size, 13);
});

test("agent activity query is bounded and reads only operational trace fields", async () => {
  const calls = [];
  const store = new SupabaseAgentStore({
    url: "https://example.supabase.co", serviceRoleKey: "server-only",
    fetchImpl: async (url) => {
      calls.push(url);
      return { ok: true, text: async () => "[]" };
    },
  });
  const result = await store.getRecentActivity({ limit: 1000 });
  assert.equal(result.runs.length, 0);
  assert.equal(result.jobs.length, 0);
  assert.equal(calls.length, 2);
  assert.ok(calls.every((url) => url.includes("limit=100")));
  assert.ok(calls[0].includes("correlation_id"));
  assert.ok(calls[1].includes("attempts"));
});


test("proposal workflow dispatches stages sequentially and stops at failed gates", async () => {
  const { ApexcoAgentOrchestrator } = await import("../src/agents/orchestrator.js");
  const coordinator = new ApexcoAgentOrchestrator({ requireSafeEnvironment: false });
  const calls = [];
  const dispatched = [];
  const store = { getEvidenceForOpportunity: async () => [{
    agent_id: "execution-simulation", evidence_type: "simulation_passed",
    details: { simulationPassed: true, quoteHash: "a".repeat(64), expiresAt: new Date(Date.now() + 10000).toISOString() },
  }] };
  const dispatch = async (type, payload) => {
    calls.push(type);
    dispatched.push({ type, payload });
    if (type === "route.verify") return { routeVerified: true, status: "route_verified" };
    if (type === "risk.evaluate") return { riskPassed: true, status: "risk_passed" };
    if (type === "execution.simulate") return { simulationPerformed: true, simulationPassed: true, status: "simulation_passed" };
    if (type === "evidence.audit") return { auditPassed: true, proposalEligible: true, evidenceId: "audit-1", status: "audit_passed" };
    if (type === "profit.calculate") return { profitable: true, status: "profitable" };
    if (type === "trade.evaluate") return { status: "awaiting_manual_approval", approved: false, executionAttempted: false };
  };
  const result = await coordinator.runProposalWorkflow({
    payload: { opportunityId: "opp-1", inputMint: "So11111111111111111111111111111111111111112",
      outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", rawAmount: "1000",
      inputUsd: 10, quotedOutputUsd: 11, correlationId: "workflow-1" },
    dispatch, store,
  });
  assert.deepEqual(calls, ["route.verify", "risk.evaluate", "execution.simulate", "evidence.audit", "profit.calculate", "trade.evaluate"]);
  assert.equal(dispatched[0].payload.amountUsd, 10);
  assert.equal(dispatched[0].payload.rawAmount, "1000");
  assert.equal(dispatched[1].payload.amountUsd, 10);
  assert.equal(dispatched[1].payload.rawAmount, "1000");
  assert.equal(result.status, "awaiting_manual_approval");
  assert.equal(result.executionAttempted, false);
  assert.equal(result.approved, false);
});

test("proposal workflow halts immediately when route verification fails", async () => {
  const { ApexcoAgentOrchestrator } = await import("../src/agents/orchestrator.js");
  const coordinator = new ApexcoAgentOrchestrator({ requireSafeEnvironment: false });
  const calls = [];
  const result = await coordinator.runProposalWorkflow({
    payload: { opportunityId: "opp-2", inputMint: "x", outputMint: "y", rawAmount: "1", inputUsd: 10, quotedOutputUsd: 11 },
    store: { getEvidenceForOpportunity: async () => [] },
    dispatch: async (type) => { calls.push(type); return { routeVerified: false, status: "route_rejected" }; },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stage, "route.verify");
  assert.deepEqual(calls, ["route.verify"]);
  assert.equal(result.executionAttempted, false);
});

test("agent store exposes bounded read-only treasury and approval queues", async () => {
  const calls = [];
  const store = new SupabaseAgentStore({
    url: "https://example.supabase.co", serviceRoleKey: "server-only",
    fetchImpl: async (url, options = {}) => {
      calls.push({ url: String(url), method: options.method || "GET" });
      return { ok: true, text: async () => "[]" };
    },
  });
  assert.equal(await store.getLatestTreasurySnapshot(), null);
  const queues = await store.getApprovalQueues({ limit: 500 });
  assert.deepEqual(queues, { tradeProposals: [], socialDrafts: [] });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.ok(calls[0].url.includes("order=observed_at.desc&limit=1"));
  assert.ok(calls[1].url.includes("status=eq.awaiting_manual_approval"));
  assert.ok(calls[2].url.includes("status=eq.draft_pending_human_approval"));
  assert.ok(calls.every((call) => call.url.includes("limit=100") || call.url.includes("limit=1")));
});
