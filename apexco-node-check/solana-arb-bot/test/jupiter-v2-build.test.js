import test from "node:test";
import assert from "node:assert/strict";
import { JupiterClient } from "../src/jupiter.js";

test("Jupiter V2 build uses the keyless api.jup.ag endpoint with safe v0 parameters", async () => {
  let requestedUrl;
  let requestHeaders;
  const client = new JupiterClient({
    apiKey: "",
    maxPerMinute: 600,
    fetchImpl: async (url, options) => {
      requestedUrl = url;
      requestHeaders = options.headers;
      return {
        ok: true,
        async json() {
          return {
            inputMint: "mint-a",
            outputMint: "mint-b",
            inAmount: "1000",
            outAmount: "900",
            transactionVersion: 0,
            swapInstruction: { programId: "program", accounts: [], data: "AQ==" },
          };
        },
      };
    },
  });
  const result = await client.build({
    inputMint: "mint-a",
    outputMint: "mint-b",
    amount: "1000",
    taker: "public-wallet",
    slippageBps: 50,
    wrapAndUnwrapSol: false,
  });
  const url = new URL(requestedUrl);
  assert.equal(url.origin, "https://api.jup.ag");
  assert.equal(url.pathname, "/swap/v2/build");
  assert.equal(url.searchParams.get("inputMint"), "mint-a");
  assert.equal(url.searchParams.get("outputMint"), "mint-b");
  assert.equal(url.searchParams.get("amount"), "1000");
  assert.equal(url.searchParams.get("taker"), "public-wallet");
  assert.equal(url.searchParams.get("transactionVersion"), "0");
  assert.equal(url.searchParams.get("wrapAndUnwrapSol"), "false");
  assert.equal(url.searchParams.get("maxBytes"), "600");
  assert.deepEqual(requestHeaders, {});
  assert.equal(result.outAmount, "900");
});

test("Jupiter V2 build fails closed on API errors", async () => {
  const client = new JupiterClient({
    maxPerMinute: 600,
    fetchImpl: async () => ({ ok: false, status: 429, async text() { return "rate limited"; } }),
  });
  await assert.rejects(() => client.build({
    inputMint: "mint-a", outputMint: "mint-b", amount: "1000", taker: "wallet",
  }), /Jupiter Swap V2 \/build -> 429/);
});
