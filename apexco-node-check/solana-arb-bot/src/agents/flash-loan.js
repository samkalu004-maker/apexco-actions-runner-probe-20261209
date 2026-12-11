/** Feasibility-only. Never borrows, builds, signs, or submits transactions. */
export function evaluateFlashLoanFeasibility(evidence = {}) {
  const reasons = [];
  if (!evidence.protocol || !evidence.protocolDocsRef) reasons.push("protocol_or_official_docs_missing");
  if (evidence.protocolSupportVerified !== true) reasons.push("flash_loan_support_not_verified");
  if (!Number.isFinite(Number(evidence.availableLiquidityUsd)) || Number(evidence.availableLiquidityUsd) <= 0) reasons.push("liquidity_unavailable");
  if (!Number.isFinite(Number(evidence.requestedAmountUsd)) || Number(evidence.requestedAmountUsd) <= 0) reasons.push("invalid_requested_amount");
  if (Number(evidence.availableLiquidityUsd) < Number(evidence.requestedAmountUsd)) reasons.push("insufficient_lender_liquidity");
  if (!Number.isFinite(Number(evidence.feeUsd)) || Number(evidence.feeUsd) < 0) reasons.push("loan_fee_unverified");
  if (evidence.atomicBorrowSwapRepayVerified !== true) reasons.push("atomic_borrow_swap_repay_not_verified");
  if (evidence.simulationPassed !== true) reasons.push("atomic_transaction_simulation_not_passed");
  return Object.freeze({ status: reasons.length ? "not_verified" : "eligible_for_manual_review", protocol: evidence.protocol || null, requestedAmountUsd: Number(evidence.requestedAmountUsd) || null, feeUsd: Number(evidence.feeUsd) || null, reasons, borrowingAttempted: false, transactionBuilt: false, signingAvailable: false });
}
