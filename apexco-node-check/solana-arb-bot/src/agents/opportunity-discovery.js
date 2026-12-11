import { createHash } from "node:crypto";
import { DexDiscovery, crossDexSpreads } from "../discovery.js";

function normalizeMints(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new TypeError("mints must contain between 1 and 20 Solana mint addresses");
  }
  const mints = [...new Set(value.map((mint) => String(mint || "").trim()))];
  if (mints.some((mint) => !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint))) {
    throw new TypeError("mints contains an invalid Solana address");
  }
  return mints;
}

const positive = (value) => Number.isFinite(Number(value)) && Number(value) > 0
  ? Number(value) : 0;

/**
 * Pool-level discovery only. DexScreener price gaps are candidates for deeper
 * checking, never executable routes or attestations. Both legs must have
 * independently reported liquidity and turnover; a strong pool must not hide
 * a weak or inactive counterparty pool in the ranking.
 */
export async function discoverPoolOpportunities({
  mints,
  fetchImpl = globalThis.fetch,
  minLiquidityUsd = 20_000,
  minVolume24hUsd = 10_000,
  minGrossBps = 30,
} = {}) {
  const addresses = normalizeMints(mints);
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  if (!Number.isFinite(minLiquidityUsd) || minLiquidityUsd < 0
    || !Number.isFinite(minVolume24hUsd) || minVolume24hUsd < 0
    || !Number.isFinite(minGrossBps) || minGrossBps < 0 || minGrossBps > 5000) {
    throw new TypeError("discovery thresholds are invalid");
  }
  const discovery = new DexDiscovery({ fetchImpl, minLiquidityUsd, chains: ["solana"] });
  const poolsByMint = await discovery.poolsForMints(addresses);
  if (discovery.lastError) throw new Error("DexScreener discovery unavailable: " + discovery.lastError);
  const pools = addresses.flatMap((mint) => poolsByMint.get(mint) || []);
  const uniquePools = [...new Map(pools.map((pool) => [pool.pairAddress || pool.url, pool])).values()];
  const spreads = crossDexSpreads(uniquePools, { minGrossBps });
  const candidates = spreads.map((spread) => {
    const buyPool = uniquePools.find((row) => row.dexId === spread.buyDex && row.pairAddress === spread.buyPool);
    const sellPool = uniquePools.find((row) => row.dexId === spread.sellDex && row.pairAddress === spread.sellPool);
    const opportunityId = createHash("sha256")
      .update([spread.pair, spread.buyPool, spread.sellPool].join("|"))
      .digest("hex");
    const observedAt = spread.observedAt || new Date().toISOString();
    const dataAgeSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(observedAt)) / 1000));
    const buyLiquidityUsd = positive(buyPool?.liquidityUsd);
    const sellLiquidityUsd = positive(sellPool?.liquidityUsd);
    const minLegLiquidityUsd = Math.min(buyLiquidityUsd, sellLiquidityUsd);
    const maxLegLiquidityUsd = Math.max(buyLiquidityUsd, sellLiquidityUsd);
    const buyVolume24hUsd = positive(buyPool?.volume24hUsd);
    const sellVolume24hUsd = positive(sellPool?.volume24hUsd);
    const minLegVolume24hUsd = Math.min(buyVolume24hUsd, sellVolume24hUsd);
    const maxLegVolume24hUsd = Math.max(buyVolume24hUsd, sellVolume24hUsd);
    const liquidityBalance = maxLegLiquidityUsd > 0 ? minLegLiquidityUsd / maxLegLiquidityUsd : 0;
    const volumeBalance = maxLegVolume24hUsd > 0 ? minLegVolume24hUsd / maxLegVolume24hUsd : 0;
    const freshnessScore = Math.max(0, 1 - dataAgeSeconds / 300);
    // Use the weaker leg's depth and turnover, then discount asymmetric pools.
    // The old max-leg turnover metric let one very active pool mask an inactive
    // counterparty and over-ranked misleading price gaps.
    const qualityMultiplier = Math.sqrt(liquidityBalance * volumeBalance);
    const rankingScore = Math.round(
      Math.max(0, Number(spread.grossBps) || 0)
      * Math.log10(1 + minLegLiquidityUsd)
      * Math.log10(1 + minLegVolume24hUsd)
      * freshnessScore * qualityMultiplier * 100
    ) / 100;
    return {
      opportunityId,
      pair: spread.pair,
      baseMint: buyPool?.baseMint || null,
      quoteMint: buyPool?.quoteMint || null,
      buyDex: spread.buyDex,
      sellDex: spread.sellDex,
      buyPool: spread.buyPool,
      sellPool: spread.sellPool,
      buyPriceUsd: spread.buyPriceUsd,
      sellPriceUsd: spread.sellPriceUsd,
      grossBps: spread.grossBps,
      buyLiquidityUsd,
      sellLiquidityUsd,
      minLegLiquidityUsd,
      buyVolume24hUsd,
      sellVolume24hUsd,
      minLegVolume24hUsd,
      liquidityBalance: Math.round(liquidityBalance * 1000) / 1000,
      volumeBalance: Math.round(volumeBalance * 1000) / 1000,
      poolCount: spread.pools || 0,
      dexes: spread.dexes || [],
      observedAt,
      dataAgeSeconds,
      freshnessScore: Math.round(freshnessScore * 1000) / 1000,
      rankingScore,
      rankingBasis: "gross_gap_x_weaker_leg_liquidity_x_weaker_leg_volume_x_leg_balance_x_freshness",
      routeEvidenceScore: 0,
      quoteType: "pool_price_discovery",
      requiresExecutableQuote: true,
      routeVerified: false,
      riskPassed: false,
      simulationPassed: false,
      tradeEligible: false,
      links: spread.links,
    };
  }).filter((candidate) => candidate.minLegLiquidityUsd >= minLiquidityUsd
    && candidate.minLegVolume24hUsd >= minVolume24hUsd)
    .sort((a, b) => b.rankingScore - a.rankingScore);
  return Object.freeze({
    source: "dexscreener_public_api",
    scannedMints: addresses.length,
    poolCount: uniquePools.length,
    candidateCount: candidates.length,
    candidates,
    executableQuotes: false,
    tradeEligible: false,
    sourceError: null,
  });
}
