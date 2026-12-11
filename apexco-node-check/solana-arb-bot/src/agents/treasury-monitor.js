const RPC_TIMEOUT_MS = 12_000;
function requireAddress(value) {
  const address = String(value || "").trim();
  if (!address || address.length < 32 || address.length > 44 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(address)) throw new TypeError("A valid public Solana wallet address is required");
  return address;
}
export async function readOnlyTreasurySnapshot({ address, rpcUrl = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com", fetchImpl = globalThis.fetch, timeoutMs = RPC_TIMEOUT_MS } = {}) {
  const owner = requireAddress(address);
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");
  const call = async (method, params) => {
    const response = await fetchImpl(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }), signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error("Solana RPC " + response.status + " for " + method);
    const payload = await response.json();
    if (payload.error) throw new Error("Solana RPC " + method + ": " + String(payload.error.message || "unknown error"));
    return payload.result;
  };
  const [balance, tokenAccounts] = await Promise.all([
    call("getBalance", [owner, { commitment: "confirmed" }]),
    call("getTokenAccountsByOwner", [owner, { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }, { encoding: "jsonParsed", commitment: "confirmed" }]),
  ]);
  const totals = new Map();
  for (const item of tokenAccounts?.value || []) {
    const info = item?.account?.data?.parsed?.info, mint = info?.mint, amount = info?.tokenAmount;
    if (!mint || !amount) continue;
    const current = totals.get(mint) || { mint, rawAmount: 0n, decimals: Number(amount.decimals || 0) };
    current.rawAmount += BigInt(amount.amount || "0");
    totals.set(mint, current);
  }
  return Object.freeze({
    address: owner, commitment: "confirmed", observedAt: new Date().toISOString(),
    slot: Number(balance?.context?.slot ?? tokenAccounts?.context?.slot ?? 0),
    solLamports: String(balance?.value ?? 0),
    tokens: [...totals.values()].map((entry) => Object.freeze({ mint: entry.mint, rawAmount: entry.rawAmount.toString(), decimals: entry.decimals })),
    mode: "read_only", signingAvailable: false, transfersAvailable: false,
  });
}
