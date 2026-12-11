import test from "node:test";
import assert from "node:assert/strict";
import { discoverPoolOpportunities } from "../src/agents/opportunity-discovery.js";
import { processAgentJob } from "../src/agents/agent-worker.js";

const BASE = "11111111111111111111111111111111";
const QUOTE = "So11111111111111111111111111111111111111112";
const pairs = [
  {
    chainId: "solana", dexId: "raydium", pairAddress: "pool-ray",
    baseToken: { address: BASE, symbol: "TEST" }, quoteToken: { address: QUOTE, symbol: "SOL" },
    priceUsd: "0.001", liquidity: { usd: 50000 }, volume: { h24: 15000 },
  },
  {
    chainId: "solana", dexId: "orca", pairAddress: "pool-orca",
    baseToken: { address: BASE, symbol: "TEST" }, quoteToken: { address: QUOTE, symbol: "SOL" },
    priceUsd: "0.00105", liquidity: { usd: 45000 }, volume: { h24: 12000 },
  },
];

const fetchPairs = async () => ({ ok: true, status: 200, json: async () => ({ pairs }) });

test("discovers cross-DEX pool gaps but never labels them executable", async () => {
  const result = await discoverPoolOpportunities({ mints: [BASE, QUOTE], fetchImpl: fetchPairs, minGrossBps: 30 });
  assert.equal(result.source, "dexscreener_public_api");
  assert.equal(result.candidateCount, 1);
  assert.equal(result.candidates[0].grossBps, 500);
  assert.equal(result.candidates[0].quoteType, "pool_price_discovery");
  assert.equal(result.candidates[0].requiresExecutableQuote, true);
  assert.equal(result.candidates[0].routeVerified, false);
  assert.equal(result.candidates[0].tradeEligible, false);
  assert.ok(result.candidates[0].rankingScore > 0);
  assert.equal(result.candidates[0].rankingBasis, "gross_gap_x_weaker_leg_liquidity_x_weaker_leg_volume_x_leg_balance_x_freshness");
  assert.equal(result.candidates[0].routeEvidenceScore, 0);
  assert.equal(result.candidates[0].minLegVolume24hUsd, 12000);
  assert.equal(result.candidates[0].minLegLiquidityUsd, 45000);
  assert.equal(result.candidates[0].liquidityBalance, 0.9);
  assert.equal(result.candidates[0].volumeBalance, 0.8);
  assert.ok(result.candidates[0].dataAgeSeconds >= 0);
  assert.equal(result.executableQuotes, false);
});

test("filters a candidate when one pool has weak turnover even if the other is active", async () => {
  const weakCounterparty = async () => ({
    ok: true, status: 200,
    json: async () => ({ pairs: pairs.map((pair, index) => ({
      ...pair,
      volume: { h24: index === 0 ? 2_000_000 : 2_500 },
    })) }),
  });
  const result = await discoverPoolOpportunities({
    mints: [BASE, QUOTE], fetchImpl: weakCounterparty, minVolume24hUsd: 10_000,
  });
  assert.equal(result.candidateCount, 0);
});

test("rejects invalid mint input and unavailable discovery sources", async () => {
  await assert.rejects(() => discoverPoolOpportunities({ mints: ["not-a-mint"] }), /invalid Solana address/);
  await assert.rejects(() => discoverPoolOpportunities({
    mints: [BASE],
    fetchImpl: async () => ({ ok: false, status: 429, headers: { get: () => "30" } }),
  }), /DexScreener discovery unavailable/);
});

test("opportunity.discover persists candidates and a run without a trade quote", async () => {
  const opportunities = [];
  const store = {
    async recordOpportunity(row) { opportunities.push(row); return [row]; },
  };
  const result = await processAgentJob(
    { id: "job-discovery-test", job_type: "opportunity.discover", payload: { mints: [BASE, QUOTE] } },
    { store, fetchImpl: fetchPairs },
  );
  assert.equal(opportunities.length, 1);
  assert.equal(opportunities[0].status, "detected");
  assert.equal(opportunities[0].net_profit_usd, null);
  assert.ok(opportunities[0].reasons.includes("pool_price_gap_requires_fresh_executable_quote"));
  assert.equal(result.source, "dexscreener_public_api");
  assert.equal(result.tradeEligible, false);
});
