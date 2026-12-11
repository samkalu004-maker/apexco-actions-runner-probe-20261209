import { randomUUID, createHash } from "node:crypto";
import { SupabaseAgentStore } from "./agent-store.js";
import { ApexcoAgentOrchestrator, assertSafeAgentEnvironment } from "./orchestrator.js";
import { calculateNetProfit } from "./trade-math.js";
import { evaluateFlashLoanFeasibility } from "./flash-loan.js";
import { screenNewToken } from "./token-screening.js";
import { createSocialDraft } from "./social-drafts.js";
import { readOnlyTreasurySnapshot } from "./treasury-monitor.js";
import { fetchMarketSnapshot } from "./market-intelligence.js";
import { discoverPoolOpportunities } from "./opportunity-discovery.js";
import { verifyJupiterRoundTrip } from "./route-verification.js";
import { evaluatePersistedOpportunityRisk } from "./risk-management.js";
import { simulatePersistedOpportunity } from "./execution-simulation.js";
import { auditOpportunityEvidence } from "./evidence-audit.js";
import { verifyEvidenceHash } from "./evidence-hash.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const JOB_AGENT_IDS = Object.freeze({
  "market.snapshot": "market-intelligence",
  "opportunity.discover": "opportunity-discovery",
  "route.verify": "route-verification",
  "risk.evaluate": "risk-management",
  "execution.simulate": "execution-simulation",
  "evidence.audit": "evidence-audit",
  "profit.calculate": "trade-sizing-profit",
  "flashloan.evaluate": "flash-loan",
  "token.screen": "new-token-discovery",
  "social.draft": "social-marketing",
  "treasury.snapshot": "treasury-profit",
  "trade.evaluate": "terminal-execution",
  "workflow.proposal": "orchestrator",
});

export async function recordJobAttempt(store, job, status, startedAt, error = null) {
  if (typeof store?.recordRun !== "function") return;
  const agentId = JOB_AGENT_IDS[job?.job_type];
  if (!agentId) throw new Error("No registered agent mapping for job type: " + String(job?.job_type));
  await store.recordRun({
    agent_id: agentId, correlation_id: String(job?.payload?.correlationId || job.id), status,
    started_at: startedAt, finished_at: new Date().toISOString(),
    attempt: Number(job.attempts || 1),
    error: error ? String(error?.message || error).slice(0, 1000) : null,
    details: { job_type: job.job_type, job_id: String(job.id), outcome: status },
  });
}


const canonicalHash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function processAgentJob(job, { store, orchestrator, env = process.env, fetchImpl = globalThis.fetch, jupiterClient = null } = {}) {
  const payload = job?.payload || {};
  switch (job?.job_type) {
    case "workflow.proposal": {
      if (!orchestrator?.runProposalWorkflow) throw new Error("Proposal workflow coordinator is unavailable");
      return orchestrator.runProposalWorkflow({
        payload: { ...payload, correlationId: payload.correlationId || String(job.id) },
        store,
        dispatch: async (jobType, stagePayload) => {
          const stageJob = { id: String(job.id), job_type: jobType, attempts: Number(job.attempts || 1), payload: stagePayload };
          const startedAt = new Date().toISOString();
          try {
            const result = await processAgentJob(stageJob, { store, orchestrator, env, fetchImpl, jupiterClient });
            await recordJobAttempt(store, stageJob, "succeeded", startedAt);
            return result;
          } catch (error) {
            await recordJobAttempt(store, stageJob, "failed", startedAt, error).catch(() => {});
            throw error;
          }
        },
      });
    }
    case "risk.evaluate": {
      return evaluatePersistedOpportunityRisk({ payload, store });
    }
    case "execution.simulate": {
      return simulatePersistedOpportunity({ payload, store, env, fetchImpl, client: jupiterClient });
    }
    case "evidence.audit": {
      return auditOpportunityEvidence({ payload, store });
    }
    case "route.verify": {
      return verifyJupiterRoundTrip({ payload, store, env, fetchImpl, client: jupiterClient });
    }
    case "opportunity.discover": {
      const discovery = await discoverPoolOpportunities({
        mints: payload.mints,
        fetchImpl,
        minLiquidityUsd: payload.minLiquidityUsd ?? 20_000,
        minGrossBps: payload.minGrossBps ?? 30,
      });
      for (const candidate of discovery.candidates) {
        await store.recordOpportunity({
          opportunity_id: candidate.opportunityId,
          status: "detected",
          input_mint: candidate.baseMint,
          output_mint: null,
          input_amount: null,
          quoted_output: null,
          quote_expires_at: null,
          net_profit_usd: null,
          evidence_ref: null,
          reasons: ["pool_price_gap_requires_fresh_executable_quote"],
          details: candidate,
        });
      }
      return discovery;
    }
    case "market.snapshot": {
      const snapshot = await fetchMarketSnapshot({ coinIds: payload.coinIds, fetchImpl, apiKey: env.COINGECKO_API_KEY || "" });
      return snapshot;
    }
    case "profit.calculate":
      return calculateNetProfit(payload);
    case "flashloan.evaluate":
      return evaluateFlashLoanFeasibility(payload);
    case "token.screen":
      return screenNewToken(payload);
    case "social.draft": {
      const draft = createSocialDraft(payload);
      const rows = await store.createSocialDraft(draft);
      return { status: draft.status, draftId: rows?.[0]?.id || null, published: false };
    }
    case "treasury.snapshot": {
      const snapshot = await readOnlyTreasurySnapshot({
        address: payload.address || env.APEXCO_PHANTOM_PUBLIC_ADDRESS,
        rpcUrl: payload.rpcUrl || env.SOLANA_RPC_URL,
        fetchImpl,
      });
      const rows = await store.recordTreasurySnapshot(snapshot);
      return { mode: "read_only", snapshotId: rows?.[0]?.id || null, address: snapshot.address, slot: snapshot.slot };
    }
    case "trade.evaluate": {
      // Caller-supplied booleans are not trusted as proof. A proposal requires
      // fresh server-persisted attestations from route, risk and simulation agents, plus the independent auditor.
      const evidence = await store.getEvidenceForOpportunity(payload.opportunityId);
      const required = [
        ["route-verification", "route_verified"],
        ["risk-management", "risk_passed"],
        ["execution-simulation", "simulation_passed"],
        ["evidence-audit", "evidence_audited"],
      ];
      const missing = required.filter(([agentId, evidenceType]) => !evidence.some((row) =>
        row.agent_id === agentId && row.evidence_type === evidenceType
        && verifyEvidenceHash(row)
        && Number.isFinite(Date.parse(row.observed_at))
        && Date.now() - Date.parse(row.observed_at) <= 60_000
        && Date.now() >= Date.parse(row.observed_at)
      ));
      const audit = evidence.find((row) => row.agent_id === "evidence-audit" && row.evidence_type === "evidence_audited");
      const simulation = evidence.find((row) => row.agent_id === "execution-simulation" && row.evidence_type === "simulation_passed");
      const simulationMatchesProposal = Boolean(simulation && verifyEvidenceHash(simulation)
        && simulation.details?.simulationPerformed === true && simulation.details?.simulationPassed === true
        && simulation.details?.inputMint === payload.inputMint
        && simulation.details?.outputMint === payload.outputMint
        && String(simulation.details?.rawInputAmount) === String(payload.rawInputAmount)
        && Number(simulation.details?.slippageBps) === Number(payload.slippageBps)
        && /^[a-f0-9]{64}$/i.test(String(payload.quoteHash || ""))
        && payload.quoteHash === simulation.details?.quoteHash
        && Number.isFinite(Date.parse(payload.quoteExpiresAt || ""))
        && Date.now() < Date.parse(payload.quoteExpiresAt)
        && Date.parse(payload.quoteExpiresAt) <= Date.parse(simulation.details?.expiresAt || "")
        && Number.isFinite(Date.parse(simulation.observed_at))
        && Date.now() >= Date.parse(simulation.observed_at)
        && Date.now() - Date.parse(simulation.observed_at) <= 15_000);
      const auditPassed = Boolean(audit && verifyEvidenceHash(audit)
        && Number.isFinite(Date.parse(audit.observed_at))
        && Date.now() >= Date.parse(audit.observed_at)
        && Date.now() - Date.parse(audit.observed_at) <= 30_000
        && audit.details?.auditPassed === true && audit.details?.proposalEligible === true
        && audit.details?.evidenceIds?.route === evidence.find((row) => row.agent_id === "route-verification" && row.evidence_type === "route_verified")?.id
        && audit.details?.evidenceIds?.risk === evidence.find((row) => row.agent_id === "risk-management" && row.evidence_type === "risk_passed")?.id
        && audit.details?.evidenceIds?.simulation === evidence.find((row) => row.agent_id === "execution-simulation" && row.evidence_type === "simulation_passed")?.id);
      const evidenceReferencePresent = evidence.some((row) =>
        row.id === payload.evidenceRef || row.source_ref === payload.evidenceRef
      );
      if (missing.length || !auditPassed || !simulationMatchesProposal || !evidenceReferencePresent) {
        return {
          opportunityId: payload.opportunityId || null,
          status: "rejected",
          approved: false,
          executionAttempted: false,
          requiresHumanApproval: true,
          reasons: [
            ...missing.map(([agentId]) => "missing_or_stale_attestation:" + agentId),
            ...(!auditPassed ? ["independent_evidence_audit_missing_or_failed"] : []),
            ...(!simulationMatchesProposal ? ["atomic_simulation_does_not_match_proposed_quote"] : []),
            ...(!evidenceReferencePresent ? ["evidence_reference_not_found"] : []),
          ],
        };
      }
      const attestedCandidate = {
        ...payload,
        routeVerified: true,
        riskPassed: true,
        simulationPassed: true,
      };
      const proposal = orchestrator.evaluateCandidate(attestedCandidate);
      if (proposal.status !== "awaiting_manual_approval") return proposal;
      const opportunity = {
        opportunity_id: proposal.opportunityId,
        status: "awaiting_manual_approval",
        input_mint: payload.inputMint || null,
        output_mint: payload.outputMint || null,
        input_amount: String(payload.inputAmount ?? payload.inputUsd),
        quoted_output: String(payload.quotedOutputUsd),
        quote_expires_at: proposal.expiresAt,
        net_profit_usd: proposal.profit.netProfitUsd,
        evidence_ref: proposal.evidenceRef,
        reasons: [],
        details: { profit: proposal.profit },
      };
      await store.recordOpportunity(opportunity);
      const quoteHash = payload.quoteHash || canonicalHash({
        opportunityId: proposal.opportunityId,
        inputAmount: payload.inputAmount ?? payload.inputUsd,
        quotedOutputUsd: payload.quotedOutputUsd,
        route: payload.route,
        quoteExpiresAt: proposal.expiresAt,
      });
      const rows = await store.createProposal({
        ...proposal,
        quoteHash,
        amount: payload.inputAmount ?? payload.inputUsd,
        route: payload.route || {},
        slippageBps: Number(payload.slippageBps || 0),
        expiresAt: proposal.expiresAt,
        details: { evidenceRef: proposal.evidenceRef, profit: proposal.profit },
      });
      return { ...proposal, proposalId: rows?.[0]?.id || null };
    }
    default:
      throw new Error("Unsupported safe-mode agent job type: " + String(job?.job_type));
  }
}

/**
 * Durable queue consumer. Only evaluates proposals, reads public chain data,
 * screens tokens and creates unpublished content drafts. It has no execution,
 * wallet-signing, transfer, or social-publishing handler.
 */
export async function runAgentWorker({
  store = null,
  env = process.env,
  workerId = "apexco-agent-" + randomUUID(),
  pollIntervalMs = 2000,
  shouldStop = () => false,
  onError = (error) => console.error("[agents] " + String(error?.message || error).slice(0, 240)),
} = {}) {
  let stopping = false;
  let activeStore = store;
  let workerStartedAt = null;
  const stop = () => { stopping = true; };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (env.APEXCO_AGENT_CLUSTER_ENABLED !== "1") {
      console.info("[agents] disabled by APEXCO_AGENT_CLUSTER_ENABLED; worker remains idle");
      while (!shouldStop() && !stopping) await sleep(pollIntervalMs);
      return { status: "disabled" };
    }
    assertSafeAgentEnvironment(env);
    const persistence = store || new SupabaseAgentStore();
    activeStore = persistence;
    const orchestrator = new ApexcoAgentOrchestrator({ env });
    const startedAt = new Date().toISOString();
    workerStartedAt = startedAt;
    const heartbeat = async (status, currentJobId = null) => {
      try {
        await persistence.heartbeatWorker({ workerId, status, startedAt, currentJobId, details: { mode: "proposal_only", agentCount: 13 } });
      } catch (error) { onError(error); }
    };
    await heartbeat("running");
    console.info("[agents] safe-mode worker started: " + workerId);
    let lastHeartbeatAt = Date.now();
    while (!shouldStop() && !stopping) {
    let job;
    try {
      job = await persistence.claimJob(workerId);
      if (Date.now() - lastHeartbeatAt >= 15_000) {
        await heartbeat("running", job?.id || null);
        lastHeartbeatAt = Date.now();
      }
      if (!job) {
        await sleep(pollIntervalMs);
        continue;
      }
      await heartbeat("running", job.id);
      const attemptStartedAt = new Date().toISOString();
      let result;
      try {
        result = await processAgentJob(job, { store: persistence, orchestrator, env });
      } catch (error) {
        onError(error);
        try { await recordJobAttempt(persistence, job, "failed", attemptStartedAt, error); }
        catch (loggingError) { onError(new Error("Could not persist agent run history: " + String(loggingError?.message || loggingError))); }
        const failureRecorded = await persistence.finishJob(
          job.id, workerId, false, null, String(error?.message || error).slice(0, 1000),
        );
        if (failureRecorded !== true && failureRecorded?.[0] !== true) {
          throw new Error("Agent job lease was lost before failure could be recorded");
        }
        continue;
      }
      const finished = await persistence.finishJob(job.id, workerId, true, result, null);
      if (finished !== true && finished?.[0] !== true) {
        throw new Error("Agent job lease was lost before successful completion");
      }
      try { await recordJobAttempt(persistence, job, "succeeded", attemptStartedAt); }
      catch (loggingError) { onError(new Error("Could not persist successful agent run history: " + String(loggingError?.message || loggingError))); }
      await heartbeat("running");
    } catch (error) {
      onError(error);
      await sleep(Math.min(pollIntervalMs * 3, 15000));
    }
  }
  } finally {
    if (env.APEXCO_AGENT_CLUSTER_ENABLED === "1" && activeStore) {
      try { await activeStore.heartbeatWorker({ workerId, status: "stopped", startedAt: workerStartedAt || new Date().toISOString(), details: { mode: "proposal_only" } }); } catch {}
    }
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
  console.info("[agents] safe-mode worker stopped: " + workerId);
}
