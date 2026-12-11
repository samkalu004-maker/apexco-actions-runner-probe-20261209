const TABLES = Object.freeze({
  runs: "apexco_agent_runs",
  opportunities: "apexco_opportunities",
  proposals: "apexco_trade_proposals",
  evidence: "apexco_evidence",
  jobs: "apexco_agent_jobs",
  treasury: "apexco_treasury_snapshots",
  social: "apexco_social_drafts",
});

export class SupabaseAgentStore {
  constructor({ url = process.env.SUPABASE_URL, serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY, fetchImpl = globalThis.fetch } = {}) {
    this.url = String(url || "").replace(/\/+$/, "");
    this.key = String(serviceRoleKey || "");
    this.fetchImpl = fetchImpl;
    if (!this.url || !this.key) throw new Error("Agent persistence requires server-side Supabase credentials");
    if (typeof this.fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  }

  async request(path, { method = "GET", body, prefer } = {}) {
    const response = await this.fetchImpl(this.url + "/rest/v1/" + path, {
      method,
      headers: {
        apikey: this.key,
        Authorization: "Bearer " + this.key,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(prefer ? { Prefer: prefer } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(12_000),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error("Supabase agent store " + response.status + ": " + raw.slice(0, 300));
    return raw ? JSON.parse(raw) : null;
  }

  async recordRun(run) {
    return this.request(TABLES.runs, { method: "POST", body: run, prefer: "return=representation" });
  }

  async recordEvidence(evidence) {
    return this.request(TABLES.evidence, { method: "POST", body: evidence, prefer: "return=representation" });
  }

  async getEvidenceForOpportunity(opportunityId) {
    const query = TABLES.evidence + "?opportunity_id=eq." + encodeURIComponent(String(opportunityId))
      + "&select=id,agent_id,evidence_type,source_ref,content_hash,observed_at,details&order=observed_at.desc&limit=50";
    const rows = await this.request(query);
    return Array.isArray(rows) ? rows : [];
  }

  async getRecentOpportunities({ limit = 25 } = {}) {
    const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    return this.request(TABLES.opportunities
      + "?select=opportunity_id,status,input_mint,output_mint,net_profit_usd,reasons,details,updated_at"
      + "&order=updated_at.desc&limit=" + boundedLimit);
  }

  async getLatestTreasurySnapshot() {
    const rows = await this.request(TABLES.treasury
      + "?select=id,commitment,slot,sol_lamports,tokens,observed_at,mode"
      + "&order=observed_at.desc&limit=1");
    return rows?.[0] || null;
  }

  async getApprovalQueues({ limit = 25 } = {}) {
    const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const [tradeProposals, socialDrafts] = await Promise.all([
      this.request(TABLES.proposals
        + "?select=id,opportunity_id,quote_hash,amount,route,slippage_bps,expires_at,status,approved_by,approved_at,execution_attempted,details,created_at"
        + "&status=eq.awaiting_manual_approval&order=created_at.desc&limit=" + boundedLimit),
      this.request(TABLES.social
        + "?select=id,platform,topic,body,status,published,created_at"
        + "&status=eq.draft_pending_human_approval&order=created_at.desc&limit=" + boundedLimit),
    ]);
    return { tradeProposals: tradeProposals || [], socialDrafts: socialDrafts || [] };
  }

  async getOpportunityForRisk(opportunityId) {
    const rows = await this.request(TABLES.opportunities + "?opportunity_id=eq." + encodeURIComponent(String(opportunityId)) + "&select=opportunity_id,status,input_mint,output_mint,details,updated_at&limit=1");
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async recordOpportunity(opportunity) {
    return this.request(TABLES.opportunities + "?on_conflict=opportunity_id", {
      method: "POST", body: opportunity,
      prefer: "resolution=merge-duplicates,return=representation",
    });
  }

  async createProposal(proposal) {
    if (proposal?.approved !== false || proposal?.status !== "awaiting_manual_approval" || proposal?.executionAttempted !== false) {
      throw new Error("Only unapproved, non-executed manual proposals may be persisted");
    }
    const slippageBps = Number(proposal.slippageBps);
    const amount = Number(proposal.amount);
    if (!proposal.opportunityId || !/^[a-f0-9]{64}$/i.test(String(proposal.quoteHash || ""))) {
      throw new Error("A stable opportunity ID and SHA-256 quote hash are required");
    }
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000) {
      throw new Error("Proposal amount or slippage limit is invalid");
    }
    const row = {
      opportunity_id: proposal.opportunityId,
      quote_hash: proposal.quoteHash,
      amount: String(proposal.amount),
      route: proposal.route,
      slippage_bps: slippageBps,
      expires_at: proposal.expiresAt,
      status: "awaiting_manual_approval",
      execution_attempted: false,
      details: proposal.details || {},
    };
    return this.request(TABLES.proposals, { method: "POST", body: row, prefer: "return=representation" });
  }

  async createSocialDraft(draft) {
    if (draft?.published !== false || draft?.status !== "draft_pending_human_approval") {
      throw new Error("Only unpublished drafts pending human approval may be persisted");
    }
    const row = {
      platform: draft.platform,
      topic: draft.topic,
      body: draft.body,
      evidence_refs: draft.evidenceRefs || [],
      status: "draft_pending_human_approval",
      published: false,
    };
    return this.request(TABLES.social, { method: "POST", body: row, prefer: "return=representation" });
  }

  async recordTreasurySnapshot(snapshot) {
    if (snapshot?.mode !== "read_only" || snapshot?.signingAvailable !== false || snapshot?.transfersAvailable !== false) {
      throw new Error("Treasury snapshots must be explicitly read-only");
    }
    const row = {
      address: snapshot.address,
      commitment: "confirmed",
      slot: snapshot.slot || null,
      sol_lamports: snapshot.solLamports || "0",
      tokens: snapshot.tokens || [],
      observed_at: snapshot.observedAt || new Date().toISOString(),
      mode: "read_only",
    };
    return this.request(TABLES.treasury, { method: "POST", body: row, prefer: "return=representation" });
  }

  async enqueueJob(jobType, payload, idempotencyKey) {
    if (!/^[a-z][a-z0-9._-]{1,79}$/.test(String(jobType || ""))) throw new TypeError("Invalid agent job type");
    if (!idempotencyKey || String(idempotencyKey).length > 180) throw new TypeError("A bounded idempotency key is required");
    const path = TABLES.jobs + "?on_conflict=idempotency_key";
    const inserted = await this.request(path, {
      method: "POST",
      body: { job_type: jobType, payload: payload || {}, idempotency_key: String(idempotencyKey) },
      prefer: "resolution=ignore-duplicates,return=representation",
    });
    if (Array.isArray(inserted) && inserted.length) return inserted[0];
    const existing = await this.request(TABLES.jobs + "?idempotency_key=eq." + encodeURIComponent(String(idempotencyKey)) + "&select=id,job_type,status&limit=1");
    return Array.isArray(existing) ? existing[0] || null : null;
  }

  async claimJob(workerId) {
    const rows = await this.request("rpc/apexco_claim_agent_job", {
      method: "POST", body: { p_worker_id: workerId }, prefer: "return=representation",
    });
    return Array.isArray(rows) ? rows[0] || null : null;
  }

  async finishJob(jobId, workerId, success, result = null, error = null) {
    return this.request("rpc/apexco_finish_agent_job", {
      method: "POST",
      body: { p_job_id: jobId, p_worker_id: workerId, p_success: Boolean(success), p_result: result, p_error: error },
    });
  }

  async heartbeatWorker({ workerId, status = "running", startedAt, currentJobId = null, details = {} }) {
    if (!workerId || !["starting", "running", "stopping", "stopped", "error"].includes(status)) {
      throw new TypeError("Invalid agent worker heartbeat");
    }
    return this.request("apexco_agent_workers?on_conflict=worker_id", {
      method: "POST",
      body: {
        worker_id: workerId,
        status,
        started_at: startedAt,
        last_heartbeat_at: new Date().toISOString(),
        current_job_id: currentJobId,
        details,
        updated_at: new Date().toISOString(),
      },
      prefer: "resolution=merge-duplicates,return=representation",
    });
  }

  async getRecentActivity({ limit = 50 } = {}) {
    const boundedLimit = Math.max(1, Math.min(100, Number(limit) || 50));
    const [runs, jobs] = await Promise.all([
      this.request(TABLES.runs + "?select=id,agent_id,correlation_id,status,started_at,finished_at,attempt,error,details,created_at&order=created_at.desc&limit=" + boundedLimit),
      this.request(TABLES.jobs + "?select=id,job_type,status,attempts,error,created_at,updated_at,completed_at&order=updated_at.desc&limit=" + boundedLimit),
    ]);
    return { runs: Array.isArray(runs) ? runs : [], jobs: Array.isArray(jobs) ? jobs : [] };
  }

  async getLatestWorker() {
    const rows = await this.request("apexco_agent_workers?select=worker_id,status,started_at,last_heartbeat_at,current_job_id,details&order=last_heartbeat_at.desc&limit=1");
    return Array.isArray(rows) ? rows[0] || null : null;
  }
}
