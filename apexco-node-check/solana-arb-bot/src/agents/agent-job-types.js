// Only jobs implemented by processAgentJob are accepted by the authenticated API.
// Every entry is proposal-only, read-only, simulation, screening, or unpublished draft work.
export const AGENT_JOB_TYPES = Object.freeze([
  "market.snapshot",
  "opportunity.discover",
  "route.verify",
  "risk.evaluate",
  "execution.simulate",
  "evidence.audit",
  "profit.calculate",
  "flashloan.evaluate",
  "token.screen",
  "social.draft",
  "treasury.snapshot",
  "trade.evaluate",
  "workflow.proposal",
]);
