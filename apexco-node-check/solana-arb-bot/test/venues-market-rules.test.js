import test from "node:test";
import assert from "node:assert/strict";
import { parseBinanceMarketRules, parseMexcMarketRules, parseGateMarketRules } from "../src/venues.js";

test("parses Binance market lot and applicable notional filters for stable-quoted spot markets", () => {
  const rules = parseBinanceMarketRules({
    symbols: [{
      symbol: "SOLUSDT", status: "TRADING", orderTypes: ["LIMIT", "MARKET"], quoteAsset: "USDT",
      filters: [
        { filterType: "MARKET_LOT_SIZE", minQty: "0.01", stepSize: "0.01" },
        { filterType: "NOTIONAL", minNotional: "5", applyMinToMarket: true },
      ],
    }],
  });
  assert.deepEqual(rules.get("SOLUSDT") && {
    minQty: rules.get("SOLUSDT").minQty,
    minNotionalUsd: rules.get("SOLUSDT").minNotionalUsd,
    source: rules.get("SOLUSDT").source,
  }, { minQty: 0.01, minNotionalUsd: 5, source: "binance-exchangeInfo" });
});

test("does not invent USD minimums for Binance non-stable quote assets", () => {
  const rules = parseBinanceMarketRules({
    symbols: [{
      symbol: "SOLETH", status: "TRADING", orderTypes: ["MARKET"], quoteAsset: "ETH",
      filters: [
        { filterType: "LOT_SIZE", minQty: "0.1" },
        { filterType: "MIN_NOTIONAL", minNotional: "0.01", applyToMarket: true },
      ],
    }],
  });
  assert.equal(rules.has("SOLETH"), false);
});

test("parses MEXC market quantity and quote amount minimums", () => {
  const rules = parseMexcMarketRules({
    symbols: [{
      symbol: "SOLUSDT", status: "ENABLED", isSpotTradingAllowed: true, orderTypes: ["LIMIT", "MARKET"],
      quoteAsset: "USDT", baseSizePrecision: "0.01", quoteAmountPrecisionMarket: "5",
    }],
  });
  assert.deepEqual(rules.get("SOLUSDT") && {
    minQty: rules.get("SOLUSDT").minQty,
    minNotionalUsd: rules.get("SOLUSDT").minNotionalUsd,
    source: rules.get("SOLUSDT").source,
  }, { minQty: 0.01, minNotionalUsd: 5, source: "mexc-exchangeInfo" });
});

test("ignores paused or non-market MEXC markets", () => {
  const rules = parseMexcMarketRules({
    symbols: [
      { symbol: "PAUSEDUSDT", status: "2", quoteAsset: "USDT", baseSizePrecision: "0.1", quoteAmountPrecisionMarket: "5" },
      { symbol: "LIMITONLYUSDT", status: "1", orderTypes: ["LIMIT"], quoteAsset: "USDT", baseSizePrecision: "0.1", quoteAmountPrecisionMarket: "5" },
    ],
  });
  assert.equal(rules.size, 0);
});

test("parses Gate.io tradable spot minimums for stable-quoted markets", () => {
  const rules = parseGateMarketRules([
    { id: "SOL_USDT", base: "SOL", quote: "USDT", trade_status: "tradable", min_base_amount: "0.01", min_quote_amount: "1" },
  ]);
  assert.deepEqual(rules.get("SOL_USDT") && {
    minQty: rules.get("SOL_USDT").minQty,
    minNotionalUsd: rules.get("SOL_USDT").minNotionalUsd,
    source: rules.get("SOL_USDT").source,
  }, { minQty: 0.01, minNotionalUsd: 1, source: "gate-spot-currency-pairs" });
});

test("Gate.io excludes paused, one-sided, missing-minimum, and non-USD-quoted markets", () => {
  const rules = parseGateMarketRules([
    { id: "PAUSED_USDT", quote: "USDT", trade_status: "untradable", min_base_amount: "0.01", min_quote_amount: "1" },
    { id: "BUYONLY_USDT", quote: "USDT", trade_status: "buyable", min_base_amount: "0.01", min_quote_amount: "1" },
    { id: "NOMIN_USDT", quote: "USDT", trade_status: "tradable", min_base_amount: null, min_quote_amount: "1" },
    { id: "SOL_ETH", quote: "ETH", trade_status: "tradable", min_base_amount: "0.01", min_quote_amount: "0.001" },
  ]);
  assert.equal(rules.size, 0);
});
