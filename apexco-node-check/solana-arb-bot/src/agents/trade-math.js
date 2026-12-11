const roundUsd = (value) => Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
const finiteNonNegative = (value, label) => {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new TypeError(label + " must be a finite non-negative number");
  return roundUsd(number);
};

/**
 * Quote output already reflects swap fees and price impact. additionalCostsUsd
 * must contain only costs not already reflected in the quote.
 */
export function calculateNetProfit({ inputUsd, quotedOutputUsd, additionalCostsUsd = 0 }) {
  const input = finiteNonNegative(inputUsd, "inputUsd");
  const output = finiteNonNegative(quotedOutputUsd, "quotedOutputUsd");
  const costs = finiteNonNegative(additionalCostsUsd, "additionalCostsUsd");
  const finalNetUsd = roundUsd(output - costs);
  const netProfitUsd = roundUsd(finalNetUsd - input);
  return Object.freeze({
    inputUsd: input,
    quotedOutputUsd: output,
    additionalCostsUsd: costs,
    finalNetUsd,
    netProfitUsd,
    netRoiBps: input > 0 ? roundUsd((netProfitUsd / input) * 10_000) : null,
    profitable: netProfitUsd > 0,
  });
}
export function calculateBenchmark50(quote) {
  return calculateNetProfit({ ...quote, inputUsd: 50 });
}
