import test from "node:test";
import assert from "node:assert/strict";
import { processOneAgentJob } from "../src/agents/agent-once.js";

const safeEnv = {
  APEXCO_AGENT_CLUSTER_ENABLED: "1",
  AUTO_TRADE: "0",
  CEX_AUTO_TRADE: "0",
  TELEGRAM_COMMANDS: "0",
};

test("on-demand processor stays disabled unless explicitly enabled", async () => {
  const result = await processOneAgentJob({ env: { ...safeEnv, APEXCO_AGENT_CLUSTER_ENABLED: "0" } });
  assert.deepEqual(result, { status: "disabled", processed: false });
});

test("on-demand processor handles no more than one claimed job", async () => {
  let claims = 0;
  const heartbeats = [];
  const finished = [];
  const store = {
    async heartbeatWorker(value) { heartbeats.push(value.status); },
    async claimJob() {
      claims++;
      return {
        id: "job-1",
        job_type: "profit.calculate",
        payload: { inputUsd: 50, quotedOutputUsd: 51.25, additionalCostsUsd: 0.25 },
      };
    },
    async finishJob(id, workerId, success, result, error) {
      finished.push({ id, workerId, success, result, error });
      return true;
    },
  };
  const result = await processOneAgentJob({ store, env: safeEnv, workerId: "test-on-demand" });
  assert.equal(claims, 1);
  assert.equal(result.status, "completed");
  assert.equal(result.processed, true);
  assert.equal(result.jobId, "job-1");
  assert.equal(finished.length, 1);
  assert.equal(finished[0].success, true);
  assert.deepEqual(heartbeats, ["running", "running", "running", "stopped"]);
});


test("on-demand processor exits cleanly when the queue is empty", async () => {
  let claims = 0;
  const store = {
    async heartbeatWorker() {},
    async claimJob() { claims++; return null; },
  };
  const result = await processOneAgentJob({ store, env: safeEnv, workerId: "test-idle" });
  assert.deepEqual(result, { status: "idle", processed: false });
  assert.equal(claims, 1);
});

test("on-demand processor reports a lost completion lease instead of claiming success", async () => {
  let finishCalls = 0;
  const store = {
    async heartbeatWorker() {},
    async claimJob() {
      return {
        id: "job-lease-lost",
        job_type: "profit.calculate",
        payload: { inputUsd: 50, quotedOutputUsd: 51.25, additionalCostsUsd: 0.25 },
      };
    },
    async finishJob(_id, _workerId, success) {
      finishCalls++;
      return success ? false : true;
    },
  };
  await assert.rejects(
    processOneAgentJob({ store, env: safeEnv, workerId: "test-lease-lost" }),
    /lease was lost/,
  );
  assert.equal(finishCalls, 1);
});
 
test("on-demand processor surfaces a lost lease when failure completion is rejected", async () => {
  let finishCalls = 0;
  const store = {
    async heartbeatWorker() {},
    async claimJob() {
      return { id: "job-failure-lease-lost", job_type: "unsupported.test", payload: {} };
    },
    async finishJob(_id, _workerId, success) {
      finishCalls++;
      assert.equal(success, false);
      return false;
    },
  };
  await assert.rejects(
    processOneAgentJob({ store, env: safeEnv, workerId: "test-failure-lease-lost" }),
    /lease was lost before failure could be recorded/,
  );
  assert.equal(finishCalls, 1);
});
