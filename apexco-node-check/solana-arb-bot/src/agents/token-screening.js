const finite = (value) => Number.isFinite(Number(value));
export function screenNewToken(candidate = {}) {
  const reasons = [];
  if (!candidate.mint || typeof candidate.mint !== "string") reasons.push("missing_mint");
  if (!candidate.poolAddress) reasons.push("missing_pool");
  if (!candidate.liquidityUsd || !finite(candidate.liquidityUsd) || Number(candidate.liquidityUsd) <= 0) reasons.push("missing_or_invalid_liquidity");
  else if (Number(candidate.liquidityUsd) < 10_000) reasons.push("liquidity_below_initial_floor");
  if (candidate.mintAuthority !== null) reasons.push("mint_authority_not_revoked_or_unverified");
  if (candidate.freezeAuthority !== null) reasons.push("freeze_authority_not_revoked_or_unverified");
  if (!finite(candidate.topHolderConcentrationPct)) reasons.push("holder_concentration_unavailable");
  else if (Number(candidate.topHolderConcentrationPct) > 20) reasons.push("top_holder_concentration_too_high");
  if (candidate.sellRouteVerified !== true) reasons.push("sell_route_not_verified");
  if (candidate.buyRouteVerified !== true) reasons.push("buy_route_not_verified");
  if (candidate.simulationPassed !== true) reasons.push("simulation_not_passed");
  return Object.freeze({ mint: candidate.mint || null, status: reasons.length ? "rejected" : "eligible_for_manual_review", reasons, approvedForTrading: false, executionAttempted: false, screenedAt: new Date().toISOString() });
}
