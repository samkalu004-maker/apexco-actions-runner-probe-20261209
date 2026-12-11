import test from "node:test";
import assert from "node:assert/strict";
import { AGENT_REGISTRY, AGENT_IDS } from "../src/agents/registry.js";
import { ApexcoAgentOrchestrator, assertSafeAgentEnvironment } from "../src/agents/orchestrator.js";
import { AGENT_JOB_TYPES } from "../src/agents/agent-job-types.js";
import { calculateBenchmark50, calculateNetProfit } from "../src/agents/trade-math.js";

const safeEnv = {
  AUTO_TRADE: "0",
  CEX_AUTO_TRADE: "0",
  TELEGRAM_COMMANDS: "0",
};

test("registers exactly 13 agents with no privileged capabilities", () => {
  assert.equal(AGENT_REGISTRY.length, 13);
  assert.equal(new Set(AGENT_IDS).size, 13);
  for (const agent of AGENT_REGISTRY) {
    assert.equal(agent.canSign, false);
    assert.equal(agent.canTransfer, false);
    assert.equal(agent.canAutoExecute, false);
    assert.equal(agent.canPublish, false);
  }
});

test("fails closed if any required safety switch is missing or enabled", () => {
  assert.equal(assertSafeAgentEnvironment(safeEnv), true);
  assert.throws(() => assertSafeAgentEnvironment({ ...safeEnv, AUTO_TRADE: "1" }), /AUTO_TRADE/);
  assert.throws(() => assertSafeAgentEnvironment({ ...safeEnv, CEX_AUTO_TRADE: "1" }), /CEX_AUTO_TRADE/);
  assert.throws(() => assertSafeAgentEnvironment({ AUTO_TRADE: "0", CEX_AUTO_TRADE: "0" }), /TELEGRAM_COMMANDS/);
});

test("calculates net profit without subtracting quoted swap costs twice", () => {
  const result = calculateNetProfit({ inputUsd: 50, quotedOutputUsd: 51.2, additionalCostsUsd: 0.3 });
  assert.equal(result.netProfitUsd, 0.9);
  assert.equal(result.finalNetUsd, 50.9);
  assert.equal(result.profitable, true);
});

test("calculates $50 benchmark using the supplied quote and separate costs", () => {
  const result = calculateBenchmark50({ quotedOutputUsd: 51.2, additionalCostsUsd: 0.3 });
  assert.equal(result.inputUsd, 50);
  assert.equal(result.netProfitUsd, 0.9);
});

test("orchestrator emits proposal only and never approves or executes", () => {
  const orchestrator = new ApexcoAgentOrchestrator({ env: safeEnv, clock: () => 1_800_000_000_000 });
  const proposal = orchestrator.evaluateCandidate({
    opportunityId: "opp-test-1",
    routeVerified: true,
    riskPassed: true,
    simulationPassed: true,
    quoteExpiresAt: new Date(1_800_000_060_000).toISOString(),
    evidenceRef: "evidence-test-1",
    inputUsd: 50,
    quotedOutputUsd: 51.2,
    additionalCostsUsd: 0.3,
  });
  assert.equal(proposal.status, "awaiting_manual_approval");
  assert.equal(proposal.approved, false);
  assert.equal(proposal.executionAttempted, false);
  assert.equal(proposal.profit.netProfitUsd, 0.9);
});

test("rejects expired, unverified or unprofitable candidates", () => {
  const orchestrator = new ApexcoAgentOrchestrator({ env: safeEnv, clock: () => 1_800_000_000_000 });
  const proposal = orchestrator.evaluateCandidate({
    opportunityId: "opp-test-2",
    routeVerified: false,
    riskPassed: true,
    simulationPassed: false,
    quoteExpiresAt: new Date(1_799_999_000_000).toISOString(),
    evidenceRef: "evidence-test-2",
    inputUsd: 50,
    quotedOutputUsd: 49,
    additionalCostsUsd: 0.2,
  });
  assert.equal(proposal.status, "rejected");
  assert.ok(proposal.reasons.includes("route_not_verified"));
  assert.ok(proposal.reasons.includes("simulation_not_passed"));
  assert.ok(proposal.reasons.includes("quote_expired_or_missing"));
  assert.ok(proposal.reasons.includes("net_profit_not_positive"));
});

test("status reports all privileged capabilities disabled", () => {
  const orchestrator = new ApexcoAgentOrchestrator({ env: safeEnv });
  const status = orchestrator.getStatus();
  assert.equal(status.agentCount, 13);
  assert.equal(status.implementedAgentCount, 13);
  assert.equal(status.registeredOnlyAgentCount, 0);
  assert.equal(status.agents.filter((agent) => agent.status === "implemented_not_live_verified").length, 13);
  assert.equal(status.agents.filter((agent) => agent.status === "not_implemented").length, 0);
  assert.equal(status.liveExecutionEnabled, false);
  assert.equal(status.walletSigningEnabled, false);
  assert.equal(status.transfersEnabled, false);
  assert.equal(status.socialPublishingEnabled, false);
});


test("API allowlist covers every safe worker job type", () => {
  assert.deepEqual(new Set(AGENT_JOB_TYPES), new Set([
    "market.snapshot", "opportunity.discover", "route.verify", "risk.evaluate",
    "execution.simulate", "evidence.audit", "profit.calculate", "flashloan.evaluate",
    "token.screen", "social.draft", "treasury.snapshot", "trade.evaluate", "workflow.proposal",
  ]));
});
