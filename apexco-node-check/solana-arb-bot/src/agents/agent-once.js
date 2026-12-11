import { randomUUID } from "node:crypto";
import { SupabaseAgentStore } from "./agent-store.js";
import { ApexcoAgentOrchestrator, assertSafeAgentEnvironment } from "./orchestrator.js";
import { processAgentJob, recordJobAttempt } from "./agent-worker.js";

/**
 * Process at most one durable queue item during an authenticated HTTP request.
 * This gives free web-service deployments an on-demand path without pretending
 * to provide a continuously running worker. Queue schema/RPCs must be migrated
 * before this endpoint can work.
 */
export async function processOneAgentJob({
  store = null,
  env = process.env,
  workerId = "apexco-on-demand-" + randomUUID(),
} = {}) {
  if (env.APEXCO_AGENT_CLUSTER_ENABLED !== "1") {
    return { status: "disabled", processed: false };
  }
  assertSafeAgentEnvironment(env);
  const persistence = store || new SupabaseAgentStore();
  const orchestrator = new ApexcoAgentOrchestrator({ env });
  const startedAt = new Date().toISOString();
  const heartbeat = (status, currentJobId = null) => persistence.heartbeatWorker({
    workerId, status, startedAt, currentJobId,
    details: { mode: "on_demand", agentCount: 13, maxJobsPerRequest: 1 },
  });
  await heartbeat("running");
  try {
    const job = await persistence.claimJob(workerId);
    if (!job) {
      await heartbeat("running");
      return { status: "idle", processed: false };
    }
    await heartbeat("running", job.id);
    const attemptStartedAt = new Date().toISOString();
    let result;
    try {
      result = await processAgentJob(job, { store: persistence, orchestrator, env });
    } catch (error) {
      await recordJobAttempt(persistence, job, "failed", attemptStartedAt, error).catch(() => {});
      const failureRecorded = await persistence.finishJob(
        job.id, workerId, false, null, String(error?.message || error).slice(0, 1000),
      );
      if (failureRecorded !== true && failureRecorded?.[0] !== true) {
        throw new Error("Agent job lease was lost before failure could be recorded");
      }
      throw error;
    }
    const finished = await persistence.finishJob(job.id, workerId, true, result, null);
    if (finished !== true && finished?.[0] !== true) throw new Error("Agent job lease was lost before successful completion");
    await recordJobAttempt(persistence, job, "succeeded", attemptStartedAt).catch(() => {});
    await heartbeat("running");
    return { status: "completed", processed: true, jobId: job.id, jobType: job.job_type, result };
  } finally {
    await heartbeat("stopped").catch(() => {});
  }
}
