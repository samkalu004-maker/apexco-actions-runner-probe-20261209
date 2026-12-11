import test from "node:test";
import assert from "node:assert/strict";
import bs58 from "../src/bs58.js";
import { simulateAtomicRoundTrip } from "../src/agents/atomic-transaction.js";

const key = (byte) => bs58.encode(new Uint8Array(32).fill(byte));
const PAYER = key(1);
const PROGRAM = key(2);
const ACCOUNT = key(3);
const A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const B = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function instruction(account = ACCOUNT) {
  return { programId: PROGRAM, accounts: [{ pubkey: PAYER, isSigner: true, isWritable: true }, { pubkey: account, isSigner: false, isWritable: true }], data: Buffer.from([1, 2, 3]).toString("base64") };
}
function computePrice(price) { const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(BigInt(price), 1); return { programId: "ComputeBudget111111111111111111111111111111", accounts: [], data: data.toString("base64") }; }
function build(inputMint, outputMint, inAmount, outAmount, { lookup = false, cleanup = null, price = 0 } = {}) {
  return {
    inputMint, outputMint, inAmount: String(inAmount), outAmount: String(outAmount),
    routePlan: [{ swapInfo: { label: "test" } }],
    transactionVersion: 0,
    computeBudgetInstructions: price ? [computePrice(price)] : [],
    setupInstructions: [],
    swapInstruction: instruction(lookup ? ACCOUNT : key(5)),
    cleanupInstruction: cleanup,
    otherInstructions: [],
    tipInstruction: null,
    addressesByLookupTableAddress: lookup ? { [key(6)]: [ACCOUNT] } : {},
    blockhashWithMetadata: { blockhash: [...bs58.decode(key(4))], lastValidBlockHeight: 999 },
  };
}
function rpcFetch() {
  let simulatedTransaction = null;
  let simulationCalls = 0;
  const fetchImpl = async (_url, options) => {
    const request = JSON.parse(options.body);
    if (request.method !== "simulateTransaction") throw new Error("Unexpected RPC method " + request.method);
    simulatedTransaction = request.params[0];
    simulationCalls++;
    assert.equal(request.params[1].sigVerify, false);
    assert.equal(request.params[1].replaceRecentBlockhash, true);
    return {
      ok: true,
      async json() {
        return { jsonrpc: "2.0", id: 1, result: { context: { slot: 100 }, value: { err: null, logs: ["simulated"], unitsConsumed: 120_000 } } };
      },
    };
  };
  return { fetchImpl, getTransaction: () => simulatedTransaction, getSimulationCalls: () => simulationCalls };
}

test("composes both Jupiter V2 builds into one unsigned v0 transaction and simulates it", async () => {
  const rpc = rpcFetch();
  const result = await simulateAtomicRoundTrip({
    firstBuild: build(A, B, 1_000_000, 2_000_000, { price: 100 }),
    secondBuild: build(B, A, 2_000_000, 990_000, { price: 200 }),
    userPublicKey: PAYER,
    rpcUrl: "https://rpc.example.invalid",
    fetchImpl: rpc.fetchImpl,
  });
  assert.equal(result.simulationPassed, true);
  assert.equal(result.simulatedUnsigned, true);
  assert.equal(result.requiredSignatures, 1);
  assert.equal(result.computeUnitLimit, 144_000);
  assert.equal(result.computeUnitPriceMicroLamports, "200");
  assert.equal(result.estimatedPriorityFeeLamports, "29");
  assert.equal(result.maxLimitSimulationPassed, true);
  assert.equal(rpc.getSimulationCalls(), 2, "max-CU estimate and final-CU transaction are both simulated");
  assert.equal(result.transactionMessageHash.length, 64);
  const wire = Buffer.from(rpc.getTransaction(), "base64");
  assert.equal(wire[0], 1);
  assert.equal(wire[65], 0x80, "message is versioned v0 and follows one zeroed signature");
  assert.equal(wire.subarray(1, 65).every((byte) => byte === 0), true);
});

test("loads lookup table addresses returned directly by both Jupiter V2 builds", async () => {
  const rpc = rpcFetch();
  const result = await simulateAtomicRoundTrip({
    firstBuild: build(A, B, 1_000_000, 2_000_000, { lookup: true }),
    secondBuild: build(B, A, 2_000_000, 990_000, { lookup: true }),
    userPublicKey: PAYER,
    rpcUrl: "https://rpc.example.invalid",
    fetchImpl: rpc.fetchImpl,
  });
  assert.equal(result.simulationPassed, true);
  assert.equal(result.loadedAccountCount, 1);
});

test("supports WSOL with wrapping disabled and rejects mismatched V2 build amounts", async () => {
  const wsol = "So11111111111111111111111111111111111111112";
  const rpc = rpcFetch();
  const result = await simulateAtomicRoundTrip({
    firstBuild: build(wsol, B, 1, 2),
    secondBuild: build(B, wsol, 2, 1),
    userPublicKey: PAYER,
    rpcUrl: "https://rpc.example.invalid",
    fetchImpl: rpc.fetchImpl,
  });
  assert.equal(result.simulationPassed, true);
  await assert.rejects(() => simulateAtomicRoundTrip({
    firstBuild: build(A, B, 1, 2),
    secondBuild: build(B, A, 3, 1),
    userPublicKey: PAYER, rpcUrl: "x", fetchImpl: rpc.fetchImpl,
  }), new RegExp("exact input/output cycle"));
});

test("rejects first-leg cleanup because it can close the intermediate token account", async () => {
  const rpc = rpcFetch();
  await assert.rejects(() => simulateAtomicRoundTrip({
    firstBuild: build(A, B, 1, 2, { cleanup: instruction() }),
    secondBuild: build(B, A, 2, 1),
    userPublicKey: PAYER, rpcUrl: "https://rpc.example.invalid", fetchImpl: rpc.fetchImpl,
  }), /First-leg cleanup/);
});
