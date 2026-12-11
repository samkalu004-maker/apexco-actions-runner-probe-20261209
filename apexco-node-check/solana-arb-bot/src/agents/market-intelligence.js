const COINGECKO_BASE = "https://api.coingecko.com/api/v3/simple/price";
const BINANCE_TICKER_BASE = "https://data-api.binance.vision/api/v3/ticker/24hr";
const BINANCE_FALLBACK_SYMBOLS = Object.freeze({ solana: "SOLUSDT", bitcoin: "BTCUSDT", ethereum: "ETHUSDT" });
const MAX_IDS = 20;
const MAX_AGE_SECONDS = 300;

function normalizeIds(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IDS) {
    throw new TypeError("coinIds must contain between 1 and 20 CoinGecko IDs");
  }
  const ids = [...new Set(value.map((id) => String(id || "").trim().toLowerCase()))];
  if (ids.some((id) => !/^[a-z0-9-]{1,80}$/.test(id))) {
    throw new TypeError("coinIds contains an invalid CoinGecko ID");
  }
  return ids;
}

/**
 * Public, read-only market snapshot. It accepts CoinGecko IDs only (never an
 * arbitrary URL), bounds request size, and rejects missing/stale price data.
 * This is market context, not a swap quote or executable route.
 */
export async function fetchMarketSnapshot({
  coinIds,
  fetchImpl = globalThis.fetch,
  clock = () => Date.now(),
  maxAgeSeconds = MAX_AGE_SECONDS,
  apiKey = "",
} = {}) {
  const ids = normalizeIds(coinIds);
  const now = clock();
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > 3600) {
    throw new TypeError("maxAgeSeconds must be between 1 and 3600");
  }
  const url = new URL(COINGECKO_BASE);
  url.searchParams.set("ids", ids.join(","));
  url.searchParams.set("vs_currencies", "usd");
  url.searchParams.set("include_24hr_change", "true");
  url.searchParams.set("include_last_updated_at", "true");
  let response;
  let body;
  let primaryError = null;
  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(String(apiKey || "").trim() ? { "x-cg-demo-api-key": String(apiKey).trim() } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response?.ok) {
      const retryAfter = response?.headers?.get?.("retry-after");
      const suffix = response?.status === 429 && retryAfter ? " (retry after " + String(retryAfter).slice(0, 80) + ")" : "";
      primaryError = new Error("CoinGecko market request failed: HTTP " + String(response?.status || "unknown") + suffix);
    } else {
      body = await response.json();
    }
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error));
  }
  if (primaryError) {
    // Independent, public Binance market-data fallback for common APEXCO assets.
    // This is market context only and never a route or executable quote.
    const unsupported = ids.filter((id) => !BINANCE_FALLBACK_SYMBOLS[id]);
    if (unsupported.length) throw new Error(primaryError.message + "; Binance fallback has no mapping for: " + unsupported.join(", "));
    const fallbackRows = await Promise.all(ids.map(async (id) => {
      const fallbackUrl = new URL(BINANCE_TICKER_BASE);
      fallbackUrl.searchParams.set("symbol", BINANCE_FALLBACK_SYMBOLS[id]);
      const fallbackResponse = await fetchImpl(fallbackUrl.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!fallbackResponse?.ok) throw new Error("Binance market fallback failed: HTTP " + String(fallbackResponse?.status || "unknown"));
      const row = await fallbackResponse.json();
      const price = Number(row?.lastPrice);
      const updatedAt = Number(row?.closeTime);
      const ageSeconds = now / 1000 - updatedAt / 1000;
      const change = row?.priceChangePercent == null ? null : Number(row.priceChangePercent);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(updatedAt)
        || ageSeconds < -30 || ageSeconds > maxAgeSeconds
        || (change !== null && !Number.isFinite(change))) {
        throw new Error("Missing, invalid, or stale Binance fallback data for " + id);
      }
      return [id, {
        priceUsd: price,
        change24hPct: change,
        sourceUpdatedAt: new Date(updatedAt).toISOString(),
        ageSeconds: Math.max(0, Math.floor(ageSeconds)),
      }];
    }));
    return Object.freeze({
      source: "binance_public_api_fallback",
      observedAt: new Date(now).toISOString(),
      coins: Object.fromEntries(fallbackRows),
      executableQuote: false,
      routeVerified: false,
      tradingDecision: "not_authorized_by_market_snapshot",
      degradedPrimarySource: "coingecko",
    });
  }
  const coins = {};
  for (const id of ids) {
    const row = body?.[id];
    const price = Number(row?.usd);
    const updatedAt = Number(row?.last_updated_at);
    const ageSeconds = now / 1000 - updatedAt;
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(updatedAt)
      || ageSeconds < -30 || ageSeconds > maxAgeSeconds) {
      throw new Error("Missing, invalid, or stale USD market data for " + id);
    }
    const change = row.usd_24h_change == null ? null : Number(row.usd_24h_change);
    if (change !== null && !Number.isFinite(change)) {
      throw new Error("Invalid 24-hour change for " + id);
    }
    coins[id] = {
      priceUsd: price,
      change24hPct: change,
      sourceUpdatedAt: new Date(updatedAt * 1000).toISOString(),
      ageSeconds: Math.max(0, Math.floor(ageSeconds)),
    };
  }
  return Object.freeze({
    source: "coingecko_public_api",
    observedAt: new Date(now).toISOString(),
    coins,
    executableQuote: false,
    routeVerified: false,
    tradingDecision: "not_authorized_by_market_snapshot",
  });
}
