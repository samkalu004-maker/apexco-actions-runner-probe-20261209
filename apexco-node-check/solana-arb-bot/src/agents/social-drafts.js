const clean = (value, max = 500) => String(value || "").replace(/[<>]/g, "").trim().slice(0, max);
export function createSocialDraft({ platform, topic, facts = [], evidenceRefs = [], performanceMode = "none" } = {}) {
  const target = String(platform || "").toLowerCase();
  if (!new Set(["facebook", "tiktok"]).has(target)) throw new TypeError("platform must be facebook or tiktok");
  if (!Array.isArray(facts) || !Array.isArray(evidenceRefs)) throw new TypeError("facts and evidenceRefs must be arrays");
  const safeFacts = facts.map((fact) => clean(fact, 240)).filter(Boolean).slice(0, 6);
  const refs = evidenceRefs.map((ref) => clean(ref, 160)).filter(Boolean).slice(0, 10);
  if (performanceMode !== "none") throw new Error("Financial performance claims are disabled until a server-side evidence verifier is integrated");
  const disclaimer = performanceMode === "simulated"
    ? "Illustrative simulation only; not actual trading performance or a guarantee of returns."
    : performanceMode === "realised"
      ? "Historical realised results are not a guarantee of future performance."
      : "Educational product information; no investment returns are promised.";
  const safeTopic = clean(topic, 180) || "APEXCO product update";
  return Object.freeze({ platform: target, topic: safeTopic, body: [safeTopic, ...safeFacts, disclaimer].join("\n\n"), evidenceRefs: refs, status: "draft_pending_human_approval", published: false, publishingAvailable: false, createdAt: new Date().toISOString() });
}
