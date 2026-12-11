/**
 * Keep the scanner health listener on Render's private network port while the
 * authenticated dashboard owns the single public PORT.
 */
export function resolveWorkerHealthPort(env = process.env) {
  const publicPort = Number(env.PORT);
  const configuredPort = Number(env.APEXCO_WORKER_HEALTH_PORT);
  const fallbackPort = Number.isInteger(publicPort) && publicPort > 0 ? publicPort + 1 : 10001;
  const workerPort = Number.isInteger(configuredPort) && configuredPort > 0
    ? configuredPort
    : fallbackPort;

  if (workerPort > 65535) throw new RangeError("APEXCO worker health port must be between 1 and 65535");
  if (Number.isInteger(publicPort) && publicPort > 0 && workerPort === publicPort) {
    throw new Error("APEXCO worker health port must differ from Render's public PORT");
  }
  return workerPort;
}

/**
 * Give only the scanner child its private PORT. The supervisor's own
 * environment remains unchanged so the dashboard still binds Render's public
 * port.
 */
export function workerEnvironment(env = process.env, workerPort) {
  return { ...env, PORT: String(workerPort) };
}
