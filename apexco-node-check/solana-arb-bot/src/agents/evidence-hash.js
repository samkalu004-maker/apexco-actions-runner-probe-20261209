import { createHash } from "node:crypto";

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, normalize(value[key])]));
  }
  return value;
}

export function canonicalEvidenceJson(value) {
  const timestamp = Date.parse(value?.observed_at || "");
  const stable = {
    opportunity_id: value?.opportunity_id ?? null,
    agent_id: value?.agent_id ?? null,
    evidence_type: value?.evidence_type ?? null,
    source_ref: value?.source_ref ?? null,
    observed_at: Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : String(value?.observed_at || ""),
    details: value?.details ?? {},
  };
  return JSON.stringify(normalize(stable));
}

export function sha256Evidence(value) {
  return createHash("sha256").update(canonicalEvidenceJson(value)).digest("hex");
}

export function verifyEvidenceHash(row) {
  if (!row || !/^[a-f0-9]{64}$/i.test(String(row.content_hash || ""))) return false;
  return sha256Evidence(row) === String(row.content_hash).toLowerCase();
}
