import test from "node:test";
import assert from "node:assert/strict";
import { fetchMarketSnapshot } from "../src/agents/market-intelligence.js";

const now = Date.parse("2026-11-15T19:00:00.000Z");
const responseFor = (body, ok = true, status = 200) => ({
  ok, status, json: async () => body,
});

test("market snapshot normalizes IDs and returns fresh public USD prices", async () => {
  let requested;
  const result = await fetchMarketSnapshot({
    coinIds: ["solana", "bitcoin", "solana"],
    apiKey: "demo-test-key",
    clock: () => now,
    fetchImpl: async (url, options) => {
      requested = { url, options };
      return responseFor({
        solana: { usd: 150, usd_24h_change: 1.25, last_updated_at: now / 1000 },
        bitcoin: { usd: 90000, usd_24h_change: -0.5, last_updated_at: now / 1000 },
      });
    },
  });
  const parsed = new URL(requested.url);
  assert.equal(parsed.searchParams.get("ids"), "solana,bitcoin");
  assert.equal(parsed.searchParams.get("vs_currencies"), "usd");
  assert.equal(requested.options.method, "GET");
  assert.equal(requested.options.headers["x-cg-demo-api-key"], "demo-test-key");
  assert.equal(result.coins.solana.priceUsd, 150);
  assert.equal(result.coins.bitcoin.change24hPct, -0.5);
  assert.equal(result.executableQuote, false);
  assert.equal(result.routeVerified, false);
});


test("market snapshot falls back to fresh Binance public prices when CoinGecko is rate limited", async () => {
  const calls = [];
  const result = await fetchMarketSnapshot({
    coinIds: ["solana", "bitcoin"],
    clock: () => now,
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes("api.coingecko.com")) {
        return { ...responseFor({}, false, 429), headers: { get: () => "30" } };
      }
      const symbol = new URL(url).searchParams.get("symbol");
      return responseFor({
        symbol,
        lastPrice: symbol === "SOLUSDT" ? "150" : "90000",
        priceChangePercent: "1.5",
        closeTime: now,
      });
    },
  });
  assert.equal(result.source, "binance_public_api_fallback");
  assert.equal(result.degradedPrimarySource, "coingecko");
  assert.equal(result.coins.solana.priceUsd, 150);
  assert.equal(result.coins.bitcoin.priceUsd, 90000);
  assert.equal(result.executableQuote, false);
  assert.equal(result.routeVerified, false);
  assert.equal(calls.length, 3);
});

test("market snapshot rejects stale or missing price data", async () => {
  await assert.rejects(() => fetchMarketSnapshot({
    coinIds: ["solana"],
    clock: () => now,
    fetchImpl: async () => responseFor({
      solana: { usd: 150, last_updated_at: now / 1000 - 301 },
    }),
  }), /stale USD market data/);
  await assert.rejects(() => fetchMarketSnapshot({
    coinIds: ["solana"],
    clock: () => now,
    fetchImpl: async () => responseFor({}),
  }), /stale USD market data/);
});

test("market snapshot rejects invalid identifiers, oversized requests and HTTP failures", async () => {
  await assert.rejects(() => fetchMarketSnapshot({ coinIds: ["../secret"] }), /invalid CoinGecko ID/);
  await assert.rejects(() => fetchMarketSnapshot({ coinIds: Array(21).fill("solana") }), /between 1 and 20/);
  await assert.rejects(() => fetchMarketSnapshot({
    coinIds: ["unknown-coin"],
    fetchImpl: async () => ({ ...responseFor({}, false, 429), headers: { get: () => "30" } }),
  }), /HTTP 429 \(retry after 30\).*no mapping/);
});

import { processAgentJob } from "../src/agents/agent-worker.js";

test("market.snapshot worker persists a market-intelligence run without creating an executable quote", async () => {
  const store = {};
  const result = await processAgentJob(
    { id: "job-market-test", job_type: "market.snapshot", payload: { coinIds: ["solana"] } },
    {
      store,
      fetchImpl: async () => responseFor({
        solana: { usd: 150, usd_24h_change: 2, last_updated_at: Math.floor(Date.now() / 1000) },
      }),
    },
  );
  assert.equal(result.observedAt !== undefined, true);
  assert.equal(result.executableQuote, false);
  assert.equal(result.routeVerified, false);
});
