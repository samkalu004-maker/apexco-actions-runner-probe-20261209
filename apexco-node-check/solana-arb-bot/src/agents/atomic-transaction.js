import { createHash } from "node:crypto";
import bs58 from "../bs58.js";

const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const COMPUTE_UNIT_LIMIT_MAX = 1_400_000;

const shortVec = (value) => {
  let n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError("Invalid short-vector length");
  const out = [];
  while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  out.push(n);
  return Buffer.from(out);
};
const bytes = (value, length, label) => {
  const b = Buffer.from(value);
  if (b.length !== length) throw new Error(label + " must be " + length + " bytes");
  return b;
};
const hash = (value) => createHash("sha256").update(value).digest("hex");

function parseInstruction(raw) {
  if (!raw || typeof raw.programId !== "string" || !Array.isArray(raw.accounts) || typeof raw.data !== "string") {
    throw new Error("Jupiter returned a malformed instruction");
  }
  const data = Buffer.from(raw.data, "base64");
  if (!data.length) throw new Error("Jupiter instruction data is empty");
  return {
    programId: raw.programId,
    accounts: raw.accounts.map((a) => ({
      pubkey: String(a.pubkey),
      isSigner: Boolean(a.isSigner),
      isWritable: Boolean(a.isWritable),
    })),
    data,
  };
}

function dedupeInstructions(list) {
  const seen = new Set();
  return list.filter((ix) => {
    const key = hash(Buffer.from(JSON.stringify({
      programId: ix.programId,
      accounts: ix.accounts,
      data: ix.data.toString("base64"),
    })));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function rpc(fetchImpl, rpcUrl, method, params) {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Solana RPC HTTP " + response.status);
  const body = await response.json();
  if (body.error) throw new Error("Solana RPC " + method + ": " + body.error.message);
  return body.result;
}

function lookupTablesFromBuilds(builds) {
  const tables = new Map();
  for (const build of builds) {
    const raw = build.addressesByLookupTableAddress || {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Jupiter returned malformed address lookup table mappings");
    }
    for (const [key, addresses] of Object.entries(raw)) {
      if (!Array.isArray(addresses) || addresses.length > 256) {
        throw new Error("Jupiter returned an invalid address lookup table address list");
      }
      const previous = tables.get(key);
      if (previous && JSON.stringify(previous) !== JSON.stringify(addresses)) {
        throw new Error("Jupiter build responses disagree about a shared address lookup table");
      }
      tables.set(key, addresses.map(String));
    }
  }
  return [...tables.entries()].map(([key, addresses]) => ({ key, addresses, lastExtendedSlot: 0n }));
}

function makeComputeBudgetInstructions(builds, unitLimit) {
  const prices = [];
  for (const build of builds) {
    for (const raw of build.computeBudgetInstructions || []) {
      const ix = parseInstruction(raw);
      if (ix.programId !== COMPUTE_BUDGET_PROGRAM || ix.accounts.length !== 0
        || ix.data.length !== 9 || ix.data[0] !== 3) {
        throw new Error("Jupiter V2 returned an unsupported compute-budget instruction");
      }
      prices.push(ix.data.readBigUInt64LE(1));
    }
  }
  const limitData = Buffer.alloc(5);
  limitData[0] = 2;
  limitData.writeUInt32LE(unitLimit, 1);
  const instructions = [{ programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: limitData }];
  const computeUnitPrice = prices.reduce((max, value) => value > max ? value : max, 0n);
  if (prices.length) {
    const priceData = Buffer.alloc(9);
    priceData[0] = 3;
    priceData.writeBigUInt64LE(computeUnitPrice, 1);
    instructions.push({ programId: COMPUTE_BUDGET_PROGRAM, accounts: [], data: priceData });
  }
  return { instructions, computeUnitPrice };
}

function compileV0Transaction({ payer, blockhash, instructions, lookupTables }) {
  const metas = new Map();
  const programIds = new Set();
  const add = (key, signer = false, writable = false, program = false) => {
    const prev = metas.get(key) || { key, signer: false, writable: false, program: false };
    prev.signer ||= signer;
    prev.writable ||= writable;
    prev.program ||= program;
    metas.set(key, prev);
  };
  add(payer, true, true);
  for (const ix of instructions) {
    programIds.add(ix.programId);
    add(ix.programId, false, false, true);
    for (const account of ix.accounts) add(account.pubkey, account.isSigner, account.isWritable);
  }
  for (const meta of metas.values()) {
    if (meta.signer && meta.key !== payer) throw new Error("Atomic simulation requires an additional signer: " + meta.key);
    if (meta.program && (meta.signer || meta.writable)) throw new Error("Program IDs must remain read-only and non-signing: " + meta.key);
  }

  const lookupCandidates = new Map();
  for (const table of lookupTables) {
    table.addresses.forEach((key, index) => {
      if (metas.has(key) && key !== payer && !programIds.has(key) && !metas.get(key).signer && !lookupCandidates.has(key)) {
        lookupCandidates.set(key, { table: table.key, index, writable: metas.get(key).writable });
      }
    });
  }
  const loadedWritable = [];
  const loadedReadonly = [];
  const lookups = [];
  for (const table of lookupTables) {
    const writable = [];
    const readonly = [];
    for (const [key, candidate] of lookupCandidates) {
      if (candidate.table !== table.key) continue;
      (candidate.writable ? writable : readonly).push({ key, index: candidate.index });
    }
    if (writable.length || readonly.length) {
      writable.sort((a, b) => a.index - b.index);
      readonly.sort((a, b) => a.index - b.index);
      loadedWritable.push(...writable.map((x) => x.key));
      loadedReadonly.push(...readonly.map((x) => x.key));
      lookups.push({ key: table.key, writable, readonly });
    }
  }
  const loaded = new Set([...loadedWritable, ...loadedReadonly]);
  const values = [...metas.values()].filter((m) => !loaded.has(m.key));
  const payerMeta = values.find((m) => m.key === payer);
  const signedWritable = values.filter((m) => m.signer && m.writable && m.key !== payer);
  const signedReadonly = values.filter((m) => m.signer && !m.writable && m.key !== payer);
  const unsignedWritable = values.filter((m) => !m.signer && m.writable && m.key !== payer);
  const unsignedReadonly = values.filter((m) => !m.signer && !m.writable && m.key !== payer);
  const staticMetas = [payerMeta, ...signedWritable, ...signedReadonly, ...unsignedWritable, ...unsignedReadonly].filter(Boolean);
  const staticKeys = staticMetas.map((m) => m.key);
  const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
  if (allKeys.length > 64) throw new Error("Atomic transaction exceeds the conservative 64-account simulation limit");
  const index = new Map(allKeys.map((key, i) => [key, i]));
  const header = Buffer.from([
    1 + signedWritable.length + signedReadonly.length,
    signedReadonly.length,
    unsignedReadonly.length,
  ]);
  const keyBytes = Buffer.concat(staticKeys.map((key) => bytes(bs58.decode(key), 32, "Account public key")));
  const compiled = instructions.map((ix) => {
    const programIndex = index.get(ix.programId);
    if (programIndex === undefined) throw new Error("Instruction program ID was not compiled");
    const accountIndexes = ix.accounts.map((a) => {
      const i = index.get(a.pubkey);
      if (i === undefined) throw new Error("Instruction account was not compiled: " + a.pubkey);
      return i;
    });
    return Buffer.concat([
      Buffer.from([programIndex]),
      shortVec(accountIndexes.length),
      Buffer.from(accountIndexes),
      shortVec(ix.data.length),
      ix.data,
    ]);
  });
  const lookupBytes = lookups.map((lookup) => Buffer.concat([
    bytes(bs58.decode(lookup.key), 32, "Lookup table public key"),
    shortVec(lookup.writable.length),
    Buffer.from(lookup.writable.map((x) => x.index)),
    shortVec(lookup.readonly.length),
    Buffer.from(lookup.readonly.map((x) => x.index)),
  ]));
  const message = Buffer.concat([
    Buffer.from([0x80]),
    header,
    shortVec(staticKeys.length),
    keyBytes,
    bytes(bs58.decode(blockhash), 32, "Recent blockhash"),
    shortVec(compiled.length),
    ...compiled,
    shortVec(lookupBytes.length),
    ...lookupBytes,
  ]);
  const signatures = Buffer.concat([
    shortVec(header[0]),
    ...Array.from({ length: header[0] }, () => Buffer.alloc(64)),
  ]);
  return {
    message,
    transaction: Buffer.concat([signatures, message]),
    staticAccountCount: staticKeys.length,
    loadedAccountCount: loadedWritable.length + loadedReadonly.length,
    requiredSignatures: header[0],
  };
}

/** Compose two Jupiter V2 builds and simulate the final unsigned v0 transaction. */
export async function simulateAtomicRoundTrip({
  firstBuild, secondBuild, userPublicKey, rpcUrl, fetchImpl = globalThis.fetch,
} = {}) {
  if (!firstBuild?.swapInstruction || !secondBuild?.swapInstruction || !rpcUrl || typeof fetchImpl !== "function") {
    throw new TypeError("Two Jupiter V2 builds and a Solana RPC are required");
  }
  if (Number(firstBuild.transactionVersion) !== 0 || Number(secondBuild.transactionVersion) !== 0) {
    throw new Error("Atomic simulator requires two Jupiter v0 builds");
  }
  if (firstBuild.inputMint !== secondBuild.outputMint
    || firstBuild.outputMint !== secondBuild.inputMint
    || String(firstBuild.outAmount) !== String(secondBuild.inAmount)) {
    throw new Error("Round-trip builds do not form an exact input/output cycle");
  }
  if (firstBuild.cleanupInstruction) {
    throw new Error("First-leg cleanup could close the intermediate account before the return swap");
  }
  if (firstBuild.tipInstruction || secondBuild.tipInstruction) {
    throw new Error("Jupiter tip instructions are not permitted in simulation");
  }
  const blockhashBytes = Buffer.from(secondBuild.blockhashWithMetadata?.blockhash || []);
  if (blockhashBytes.length !== 32) throw new Error("Jupiter V2 build did not return a valid recent blockhash");
  const blockhash = bs58.encode(blockhashBytes);
  const baseInstructions = [
    ...dedupeInstructions([...(firstBuild.setupInstructions || []), ...(secondBuild.setupInstructions || [])].map(parseInstruction)),
    parseInstruction(firstBuild.swapInstruction),
    ...(firstBuild.otherInstructions || []).map(parseInstruction),
    parseInstruction(secondBuild.swapInstruction),
    ...(secondBuild.cleanupInstruction ? [parseInstruction(secondBuild.cleanupInstruction)] : []),
    ...(secondBuild.otherInstructions || []).map(parseInstruction),
  ];
  const lookupTables = lookupTablesFromBuilds([firstBuild, secondBuild]);
  const compileWithLimit = (unitLimit) => {
    const budget = makeComputeBudgetInstructions([firstBuild, secondBuild], unitLimit);
    return { ...compileV0Transaction({
      payer: userPublicKey,
      blockhash,
      instructions: [...budget.instructions, ...baseInstructions],
      lookupTables,
    }), computeUnitPrice: budget.computeUnitPrice };
  };
  const maxCompiled = compileWithLimit(COMPUTE_UNIT_LIMIT_MAX);
  if (maxCompiled.transaction.length > 1232) {
    throw new Error("Atomic transaction exceeds Solana packet-size limit (1232 bytes)");
  }
  const maxSimulation = await rpc(fetchImpl, rpcUrl, "simulateTransaction", [
    maxCompiled.transaction.toString("base64"),
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" },
  ]);
  const maxPassed = maxSimulation?.value?.err === null;
  const maxUnits = Number(maxSimulation?.value?.unitsConsumed || 0);
  const estimatedLimit = maxPassed && maxUnits > 0
    ? Math.min(Math.ceil(maxUnits * 1.2), COMPUTE_UNIT_LIMIT_MAX)
    : COMPUTE_UNIT_LIMIT_MAX;
  const finalCompiled = estimatedLimit === COMPUTE_UNIT_LIMIT_MAX
    ? maxCompiled
    : compileWithLimit(estimatedLimit);
  if (finalCompiled.transaction.length > 1232) {
    throw new Error("Atomic transaction exceeds Solana packet-size limit (1232 bytes)");
  }
  const finalSimulation = estimatedLimit === COMPUTE_UNIT_LIMIT_MAX
    ? maxSimulation
    : await rpc(fetchImpl, rpcUrl, "simulateTransaction", [
      finalCompiled.transaction.toString("base64"),
      { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" },
    ]);
  const priorityFeeLamports = (finalCompiled.computeUnitPrice * BigInt(estimatedLimit) + 999_999n) / 1_000_000n;
  return {
    simulationPassed: maxPassed && finalSimulation?.value?.err === null,
    simulationError: maxPassed ? (finalSimulation?.value?.err ?? null) : (maxSimulation?.value?.err ?? null),
    logs: Array.isArray(finalSimulation?.value?.logs)
      ? finalSimulation.value.logs
      : (Array.isArray(maxSimulation?.value?.logs) ? maxSimulation.value.logs : []),
    unitsConsumed: finalSimulation?.value?.unitsConsumed ?? maxSimulation?.value?.unitsConsumed ?? null,
    simulationSlot: finalSimulation?.context?.slot ?? maxSimulation?.context?.slot ?? null,
    blockhash,
    lastValidBlockHeight: secondBuild.blockhashWithMetadata.lastValidBlockHeight ?? null,
    transactionMessageHash: hash(finalCompiled.message),
    maxLimitMessageHash: hash(maxCompiled.message),
    transactionByteLength: finalCompiled.transaction.length,
    staticAccountCount: finalCompiled.staticAccountCount,
    loadedAccountCount: finalCompiled.loadedAccountCount,
    requiredSignatures: finalCompiled.requiredSignatures,
    computeUnitLimit: estimatedLimit,
    computeUnitPriceMicroLamports: finalCompiled.computeUnitPrice.toString(),
    estimatedPriorityFeeLamports: priorityFeeLamports.toString(),
    maxLimitSimulationPassed: maxPassed,
    simulatedUnsigned: true,
  };
}
