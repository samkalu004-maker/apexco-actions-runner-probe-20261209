import test from "node:test";
import assert from "node:assert/strict";
import { scanCrossVenue } from "../src/cexarb.js";

function statuses({ buyAskQty = 3, sellBidQty = 3 } = {}) {
  return [
    {
      id: "binance", ok: true, executable: true, feeBps: 10, makerFeeBps: 10,
      rows: [{ venue: "binance", venueSymbol: "SOLUSDT", base: "SOL", quote: "USDT", bid: 9.99, ask: 10, bidQty: 5, askQty: buyAskQty, minQty: 0.01, minNotionalUsd: 5 }],
    },
    {
      id: "mexc", ok: true, executable: true, feeBps: 5, makerFeeBps: 0,
      rows: [{ venue: "mexc", venueSymbol: "SOLUSDT", base: "SOL", quote: "USDT", bid: 10.2, ask: 10.21, bidQty: sellBidQty, askQty: 5, minQty: 0.01, minNotionalUsd: 5 }],
    },
  ];
}

const options = { minNetBps: 0, minNetUsd: 0, sizeUsd: 20, maxEdgeBps: 300, topPerPair: 10 };

test("marks a cross-venue row tradable only when both touch sizes cover the requested notional", () => {
  const result = scanCrossVenue(statuses(), options);
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.equal(row.requiredBaseQty, 2);
  assert.equal(row.depthVerified, true);
  assert.equal(row.tradable, true);
});

test("blocks an apparent edge when either top-of-book side lacks depth", () => {
  const result = scanCrossVenue(statuses({ buyAskQty: 1.5 }), options);
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.equal(row.depthVerified, false);
  assert.equal(row.tradable, false);
  assert.ok(row.reasons.some((reason) => reason.includes("depth")));
});

test("blocks a trade when rebalance cost consumes the minimum net-profit floor", () => {
  const result = scanCrossVenue(statuses(), { ...options, minNetUsd: 0.1, transferCostUsd: 0.5 });
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.ok(row.netUsdAfterTransfer < 0.1);
  assert.equal(row.tradable, false);
  assert.ok(row.reasons.some((reason) => reason.includes("rebalance cost")));
});

test("does not call rows executable when the exchange API is scan-only", () => {
  const input = statuses();
  input[0].executable = false;
  const result = scanCrossVenue(input, options);
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.equal(row.tradable, false);
  assert.ok(row.reasons.some((reason) => reason.includes("scan-only")));
});
test("blocks opportunities when exchange minimum-order metadata is missing", () => {
  const input = statuses();
  delete input[0].rows[0].minQty;
  const result = scanCrossVenue(input, options);
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.equal(row.marketRulesVerified, false);
  assert.equal(row.tradable, false);
  assert.ok(row.reasons.some((reason) => reason.includes("minimum-order filters are unavailable")));
});

test("blocks opportunities below either venue minimum base quantity or notional", () => {
  const input = statuses();
  input[0].rows[0].minQty = 2.5;
  input[1].rows[0].minNotionalUsd = 30;
  const result = scanCrossVenue(input, options);
  const row = result.rows.find((r) => r.buyVenue === "binance" && r.sellVenue === "mexc");
  assert.equal(row.tradable, false);
  assert.ok(row.reasons.some((reason) => reason.includes("minimum base quantity")));
  assert.ok(row.reasons.some((reason) => reason.includes("minimum order value")));
});
