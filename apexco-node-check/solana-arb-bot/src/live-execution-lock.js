/**
 * Last-line kill switch for every real-money execution path.
 *
 * Paper scanners never call this. Signing, transaction submission and
 * exchange order placement must call it immediately before execution.
 * The default is locked: only an explicit LIVE_EXECUTION_ENABLED=1 on the
 * server can make a live path available. UI/auto-trade state cannot override
 * this deployment-level kill switch.
 */
export function liveExecutionEnabled(env = process.env) {
  return env.LIVE_EXECUTION_ENABLED === '1';
}

export function assertLiveExecutionEnabled(env = process.env, operation = 'Live execution') {
  if (!liveExecutionEnabled(env)) {
    const error = new Error(`${operation} is locked: set LIVE_EXECUTION_ENABLED=1 on the server only after live-mode safety checks and explicit operator approval.`);
    error.code = 'LIVE_EXECUTION_LOCKED';
    throw error;
  }
  return true;
}
