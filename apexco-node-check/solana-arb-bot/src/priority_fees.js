/**
 * Dynamic priority fee oracle for Solana transactions.
 * 
 * Queries Helius getRecentPrioritizationFees for real-time fee market data,
 * then computes a statistically robust optimal fee (75th percentile) to 
 * keep transactions competitive without overpaying.
 * 
 * Usage:
 *   const feeLamports = await fetchOptimalPriorityFeeLamports([poolKey1, poolKey2]);
 *   const { swapTransaction } = await config.jupiter.buildSwapTransaction({
 *     quote: leg,
 *     userPublicKey: wallet.publicKey.toBase58(),
 *     maxPriorityFeeLamports: feeLamports,
 *   });
 */

import axios from 'axios';

const HELUS_MEV_URL = process.env.HELIUS_MEV_URL || 'https://helius-rpc.com';

/**
 * Fetches recent prioritization fees from Helius and returns the optimal
 * lamports amount based on the 75th percentile of the observed market.
 * 
 * @param {string[]} poolAddressArray - Array of pool/mint addresses to query fees for
 * @returns {number} Optimal prioritization fee in lamports (safe fallback included)
 */
async function fetchOptimalPriorityFeeLamports(poolAddressArray) {
  try {
    const response = await axios.post(HELIUS_MEV_URL, {
      jsonrpc: "2.0",
      id: "priority-fee-fetch",
      method: "getRecentPrioritizationFees",
      params: [poolAddressArray]
    });

    const feeRecords = response.data?.result || [];
    if (feeRecords.length === 0) return 50000; // Safe fallback standard flat fee

    // Sort fee records to isolate the 75th percentile, ensuring competitive positioning
    const sortedFees = feeRecords
      .map(f => f.prioritizationFee)
      .sort((a, b) => a - b);
    
    const percentileIndex = Math.floor(sortedFees.length * 0.75);
    const optimalMicroLamports = sortedFees[percentileIndex] || 50000;

    // Convert micro-lamports (per-CU pricing) to direct lamports allocation
    // The factor 200_000 approximates typical CU count for a simple transfer/swap
    const calculatedFeeLamports = Math.floor(
      (optimalMicroLamports * 200_000) / 1_000_000
    );
    
    // Guardrails: never below 10k, never above 1.5M (0.0015 SOL)
    return Math.min(Math.max(calculatedFeeLamports, 10_000), 1_500_000);
  } catch (err) {
    console.warn(
      "⚠️ Failed to fetch real-time prioritization fees; reverting to standard configuration boundary."
    );
    return 50000;
  }
}

/**
 * Convenience: fetch fees for a single pool/mint address.
 * Delegates to fetchOptimalPriorityFeeLamports with a single-element array.
 * 
 * @param {string} poolAddress - Single pool or token mint address
 * @returns {number} Optimal prioritization fee in lamports
 */
async function fetchOptimalPriorityFeeForPool(poolAddress) {
  return fetchOptimalPriorityFeeLamports([poolAddress]);
}

/**
 * Exports for module integration.
 */
export { fetchOptimalPriorityFeeLamports, fetchOptimalPriorityFeeForPool };

// Allow direct execution for diagnostics
if (require.main === module) {
  (async () => {
    // Example: fetch fees for common JUP/SOL pool addresses
    const examplePools = [
      "JUPyHWjbD7vVb4wTV5QUEQFeastyNmqvfYP6Jubkp", // Example JUP-SOL pool
      "So11111111111111111111111111111111111111122", // SOL mint
    ];
    const fee = await fetchOptimalPriorityFeeLamports(examplePools);
    console.log(`📡 Optimal priority fee: ${fee} lamports (≈ ${(fee / 1e9).toFixed(6)} SOL)`);
  })();
}