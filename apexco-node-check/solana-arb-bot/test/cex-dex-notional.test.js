import test from "node:test";
import assert from "node:assert/strict";
import { Scanner } from "../src/scanner.js";

test("DEX-to-CEX profit and priority-fee cost use the pair-specific notional", () => {
  const scanner = new Scanner({
    jupiter: {},
    config: {
      tradeAmountUsd: 5,
      executionBufferBps: 8,
      estPriorityFeeLamports: 1_000_000,
      minProfitBps: 40,
      minProfitUsd: 0.01,
      binance: { feeBps: 10, maxQuoteAgeSec: 120, maxEdgeBps: 300 },
    },
  });
  const result = scanner.evaluateCexSpread({
    pair: { id: "SOL/USDT", base: "SOL", quote: "USDT" },
    dexQuote: { inAmount: "1000000000", outAmount: "100000000" },
    cex: { bid: 102, ask: 102.1 },
    quoteUsd: 1,
    dexQuoteAgeSec: 1,
    notionalUsd: 2,
  });
  assert.ok(result);
  assert.equal(result.costBps, 23);
  assert.equal(result.netBps, 177);
  assert.equal(result.profitUsd, 0.0354);
  assert.equal(result.meetsThreshold, true);
});
