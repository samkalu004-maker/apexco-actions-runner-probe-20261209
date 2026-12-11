import { AGENT_REGISTRY } from "./registry.js";
import { calculateNetProfit } from "./trade-math.js";

export const SAFE_AGENT_DEFAULTS = Object.freeze({
  AUTO_TRADE: "0",
  CEX_AUTO_TRADE: "0",
  TELEGRAM_COMMANDS: "0",
  tradeAuthority: "manual",
  treasuryMode: "read_only",
  socialPublishing: "approval_required",
});

export function assertSafeAgentEnvironment(env = process.env) {
  const violations = Object.entries({
    AUTO_TRADE: "0",
    CEX_AUTO_TRADE: "0",
    TELEGRAM_COMMANDS: "0",
  }).filter(([key, expected]) => String(env[key] ?? "") !== expected);
  if (violations.length) {
    throw new Error("Agent cluster refused to start: required safe settings are missing or enabled: " +
      violations.map(([key]) => key).join(", "));
  }
  return true;
}

const isFutureDate = (value, nowMs) => {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > nowMs;
};

/**
 * Proposal-only orchestration. It never invokes a wallet, signer, executor,
 * social publisher, or transfer API. All approvals are human decisions.
 */
export class ApexcoAgentOrchestrator {
  constructor({ clock = () => Date.now(), requireSafeEnvironment = true, env = process.env } = {}) {
    if (requireSafeEnvironment) assertSafeAgentEnvironment(env);
    this.clock = clock;
    this.agents = AGENT_REGISTRY;
  }

  getStatus() {
    return Object.freeze({
      agentCount: this.agents.length,
      agents: this.agents.map(({ id, name, role, implementation }) => ({
        id, name, role,
        status: implementation === "implemented" ? "implemented_not_live_verified" : "not_implemented",
        implementation,
      })),
      implementedAgentCount: this.agents.filter(({ implementation }) => implementation === "implemented").length,
      registeredOnlyAgentCount: this.agents.filter(({ implementation }) => implementation !== "implemented").length,
      mode: "proposal_only",
      tradeApproval: "manual",
      treasury: "read_only",
      socialPublishing: "approval_required",
      liveExecutionEnabled: false,
      walletSigningEnabled: false,
      transfersEnabled: false,
      socialPublishingEnabled: false,
    });
  }

  async runProposalWorkflow({ payload, dispatch, store }) {
    const required = ["opportunityId", "inputMint", "outputMint", "rawAmount", "inputUsd", "quotedOutputUsd"];
    const missing = required.filter((key) => payload?.[key] === undefined || payload?.[key] === null || payload?.[key] === "");
    if (missing.length) return { status: "blocked", stage: "validation", reasons: missing.map((key) => "missing_" + key), executionAttempted: false };
    if (typeof dispatch !== "function" || !store?.getEvidenceForOpportunity) {
      throw new TypeError("workflow dispatch and evidence persistence are required");
    }
    const workflowId = String(payload.correlationId || payload.opportunityId);
    const stages = [];
    const run = async (jobType, stagePayload, pass) => {
      const result = await dispatch(jobType, { ...stagePayload, correlationId: workflowId });
      stages.push({ jobType, status: result?.status || "completed" });
      if (!pass(result)) {
        return { blocked: true, result, stage: jobType };
      }
      return { blocked: false, result };
    };
    const tradeAmountUsd = Number(payload.amountUsd ?? payload.inputUsd);
    const route = await run("route.verify", {
      opportunityId: payload.opportunityId, inputMint: payload.inputMint,
      outputMint: payload.outputMint, rawAmount: String(payload.rawAmount),
      amountUsd: tradeAmountUsd,
      slippageBps: Number(payload.slippageBps ?? 50),
    }, (r) => r?.routeVerified === true);
    if (route.blocked) return { workflowId, status: "blocked", stage: route.stage, stages, result: route.result, executionAttempted: false };

    const risk = await run("risk.evaluate", {
      opportunityId: payload.opportunityId, inputMint: payload.inputMint,
      outputMint: payload.outputMint, rawAmount: String(payload.rawAmount),
      amountUsd: tradeAmountUsd,
    }, (r) => r?.riskPassed === true);
    if (risk.blocked) return { workflowId, status: "blocked", stage: risk.stage, stages, result: risk.result, executionAttempted: false };

    const simulation = await run("execution.simulate", { opportunityId: payload.opportunityId },
      (r) => r?.simulationPerformed === true && r?.simulationPassed === true);
    if (simulation.blocked) return { workflowId, status: "blocked", stage: simulation.stage, stages, result: simulation.result, executionAttempted: false };

    const audit = await run("evidence.audit", { opportunityId: payload.opportunityId },
      (r) => r?.auditPassed === true && r?.proposalEligible === true);
    if (audit.blocked) return { workflowId, status: "blocked", stage: audit.stage, stages, result: audit.result, executionAttempted: false };

    const profit = await run("profit.calculate", {
      inputUsd: Number(payload.inputUsd), quotedOutputUsd: Number(payload.quotedOutputUsd),
      additionalCostsUsd: Number(payload.additionalCostsUsd ?? 0),
    }, (r) => r?.profitable === true);
    if (profit.blocked) return { workflowId, status: "blocked", stage: profit.stage, stages, result: profit.result, executionAttempted: false };

    const evidence = await store.getEvidenceForOpportunity(payload.opportunityId);
    const simulationEvidence = evidence.find((row) => row.agent_id === "execution-simulation"
      && row.evidence_type === "simulation_passed" && row.details?.simulationPassed === true);
    if (!simulationEvidence) {
      return { workflowId, status: "blocked", stage: "trade.evaluate", stages, reasons: ["simulation_evidence_missing"], executionAttempted: false };
    }
    const proposal = await run("trade.evaluate", {
      opportunityId: payload.opportunityId,
      inputMint: payload.inputMint, outputMint: payload.outputMint,
      inputAmount: payload.inputAmount ?? payload.inputUsd,
      rawInputAmount: String(payload.rawAmount),
      inputUsd: Number(payload.inputUsd), quotedOutputUsd: Number(payload.quotedOutputUsd),
      additionalCostsUsd: Number(payload.additionalCostsUsd ?? 0),
      slippageBps: Number(payload.slippageBps ?? 50),
      quoteHash: simulationEvidence.details?.quoteHash,
      quoteExpiresAt: simulationEvidence.details?.expiresAt,
      evidenceRef: audit.result?.evidenceId,
      route: payload.route || {},
    }, (r) => r?.status === "awaiting_manual_approval" && r?.approved === false && r?.executionAttempted === false);
    if (proposal.blocked) return { workflowId, status: "blocked", stage: proposal.stage, stages, result: proposal.result, executionAttempted: false };
    return {
      workflowId, status: "awaiting_manual_approval", stages,
      proposal: proposal.result, profit: profit.result,
      approved: false, executionAttempted: false,
      requiresHumanApproval: true,
    };
  }

  evaluateCandidate(candidate) {
    if (!candidate || typeof candidate !== "object") {
      throw new TypeError("candidate must be an object");
    }
    const reasons = [];
    if (!candidate.opportunityId || typeof candidate.opportunityId !== "string") reasons.push("missing_opportunity_id");
    if (!candidate.routeVerified) reasons.push("route_not_verified");
    if (!candidate.riskPassed) reasons.push("risk_checks_not_passed");
    if (!candidate.simulationPassed) reasons.push("simulation_not_passed");
    if (!isFutureDate(candidate.quoteExpiresAt, this.clock())) reasons.push("quote_expired_or_missing");
    if (!candidate.evidenceRef || typeof candidate.evidenceRef !== "string") reasons.push("missing_evidence_reference");

    let profit = null;
    try {
      profit = calculateNetProfit({
        inputUsd: candidate.inputUsd,
        quotedOutputUsd: candidate.quotedOutputUsd,
        additionalCostsUsd: candidate.additionalCostsUsd ?? 0,
      });
      if (!profit.profitable) reasons.push("net_profit_not_positive");
    } catch (error) {
      reasons.push("invalid_profit_inputs");
    }

    return Object.freeze({
      opportunityId: candidate.opportunityId ?? null,
      status: reasons.length ? "rejected" : "awaiting_manual_approval",
      approved: false,
      executionAttempted: false,
      profit,
      reasons,
      requiresHumanApproval: true,
      expiresAt: candidate.quoteExpiresAt ?? null,
      evidenceRef: candidate.evidenceRef ?? null,
    });
  }
}
