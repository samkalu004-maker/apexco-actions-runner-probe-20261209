import test from "node:test";
import assert from "node:assert/strict";
import { verifyJupiterRoundTrip } from "../src/agents/route-verification.js";
import { processAgentJob } from "../src/agents/agent-worker.js";

const A = "So11111111111111111111111111111111111111112";
const B = "11111111111111111111111111111111";
const TAKER = "11111111111111111111111111111111";
const payload = {
  opportunityId: "opp-route-test",
  inputMint: A,
  outputMint: B,
  rawAmount: "100000000",
  amountUsd: 25,
  slippageBps: 50,
};
function build(args, outAmount, dex) {
  return {
    inputMint: args.inputMint,
    outputMint: args.outputMint,
    inAmount: String(args.amount),
    outAmount,
    transactionVersion: 0,
    routePlan: [{ swapInfo: { label: dex } }],
    computeBudgetInstructions: [],
    setupInstructions: [],
    swapInstruction: { programId: TAKER, accounts: [], data: "AQ==" },
    cleanupInstruction: null,
    otherInstructions: [],
    addressesByLookupTableAddress: {},
  };
}
function stubClient() {
  const calls = [];
  return {
    calls,
    async build(args) {
      calls.push(args);
      return calls.length === 1
        ? build(args, "250000", "Raydium")
        : build(args, "99000000", "Orca");
    },
  };
}
const env = { APEXCO_PHANTOM_PUBLIC_ADDRESS: TAKER };

test("verifies exact-size Jupiter V2 build round trip and persists hashed route evidence", async () => {
  const client = stubClient();
  const saved = [];
  const store = { async recordEvidence(row) { saved.push(row); return [{ id: "evidence-route-1" }]; } };
  let now = 1_800_000_000_000;
  const result = await verifyJupiterRoundTrip({
    payload, store, client, env, clock: () => now++,
  });
  assert.equal(client.calls.length, 2);
  assert.equal(client.calls[0].amount, "100000000");
  assert.equal(client.calls[1].amount, "250000");
  assert.equal(client.calls[0].taker, TAKER);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].agent_id, "route-verification");
  assert.equal(saved[0].evidence_type, "route_verified");
  assert.equal(saved[0].source_ref, "jupiter_swap_v2_build");
  assert.equal(saved[0].details.amountUsd, 25);
  assert.equal(saved[0].details.rawInputAmount, payload.rawAmount);
  assert.match(saved[0].content_hash, /^[a-f0-9]{64}$/);
  assert.equal(result.routeVerified, true);
  assert.equal(result.roundTripOutputAmount, "99000000");
  assert.equal(result.riskPassed, false);
  assert.equal(result.simulationPassed, false);
  assert.equal(result.executionAuthorized, false);
});

test("rejects missing routes, stale build sequences and invalid input", async () => {
  const store = { async recordEvidence() { throw new Error("must not persist"); } };
  await assert.rejects(() => verifyJupiterRoundTrip({
    payload: { ...payload, rawAmount: "1e8" }, store, client: stubClient(), env,
  }), /positive integer string/);
  await assert.rejects(() => verifyJupiterRoundTrip({
    payload, store, client: { async build() { return null; } }, env,
  }), /first-leg build/);
  let ticks = 0;
  await assert.rejects(() => verifyJupiterRoundTrip({
    payload, store, client: stubClient(), env,
    clock: () => ticks++ === 0 ? 1000 : 22001,
  }), /freshness window/);
});

test("route.verify queue job delegates to V2 verifier and persists route evidence", async () => {
  const saved = [];
  const store = { async recordEvidence(row) { saved.push(row); return [{ id: "route-job-evidence" }]; } };
  const client = stubClient();
  const result = await processAgentJob(
    { id: "job-route-test", job_type: "route.verify", payload },
    { store, env, fetchImpl: globalThis.fetch, jupiterClient: client },
  );
  assert.equal(result.routeVerified, true);
  assert.equal(saved[0].opportunity_id, payload.opportunityId);
});
