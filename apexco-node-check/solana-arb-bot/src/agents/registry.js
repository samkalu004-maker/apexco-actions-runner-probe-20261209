export const AGENT_REGISTRY = Object.freeze([
  { id: "orchestrator", name: "Master Orchestrator", role: "workflow_coordination", implementation: "implemented" },
  { id: "market-intelligence", name: "Market Intelligence", role: "market_data", implementation: "implemented" },
  { id: "opportunity-discovery", name: "Opportunity Discovery", role: "opportunity_detection", implementation: "implemented" },
  { id: "route-verification", name: "Route Verification", role: "quote_verification", implementation: "implemented" },
  { id: "trade-sizing-profit", name: "Trade Sizing & Profit", role: "profit_estimation", implementation: "implemented" },
  { id: "flash-loan", name: "Flash Loan", role: "loan_feasibility", implementation: "implemented" },
  { id: "risk-management", name: "Risk Management", role: "risk_gate", implementation: "implemented" },
  { id: "execution-simulation", name: "Execution Simulation", role: "simulation", implementation: "implemented" },
  { id: "evidence-audit", name: "Evidence & Audit", role: "audit", implementation: "implemented" },
  { id: "treasury-profit", name: "Treasury & Profit", role: "read_only_treasury", implementation: "implemented" },
  { id: "terminal-execution", name: "Terminal Execution", role: "manual_trade_proposals", implementation: "implemented" },
  { id: "new-token-discovery", name: "New Token Discovery", role: "mint_screening", implementation: "implemented" },
  { id: "social-marketing", name: "Social Media Marketing", role: "content_drafts", implementation: "implemented" },
].map((agent) => Object.freeze({
  ...agent,
  canSign: false,
  canTransfer: false,
  canAutoExecute: false,
  canPublish: false,
})));

export const AGENT_IDS = Object.freeze(AGENT_REGISTRY.map(({ id }) => id));

export function getAgent(agentId) {
  return AGENT_REGISTRY.find((agent) => agent.id === agentId) ?? null;
}
