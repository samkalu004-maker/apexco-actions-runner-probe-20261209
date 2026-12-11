import test from "node:test";
import assert from "node:assert/strict";
import { resolveWorkerHealthPort, workerEnvironment } from "../src/runtime-ports.js";

test("places scanner health listener on a private port beside Render public port", () => {
  assert.equal(resolveWorkerHealthPort({ PORT: "10000" }), 10001);
});

test("uses explicit private health port when configured", () => {
  assert.equal(resolveWorkerHealthPort({ PORT: "10000", APEXCO_WORKER_HEALTH_PORT: "12000" }), 12000);
});

test("uses stable private default outside Render", () => {
  assert.equal(resolveWorkerHealthPort({}), 10001);
});

test("rejects a health listener collision with public port", () => {
  assert.throws(() => resolveWorkerHealthPort({ PORT: "10000", APEXCO_WORKER_HEALTH_PORT: "10000" }), /must differ/);
});

test("rejects invalid out-of-range ports", () => {
  assert.throws(() => resolveWorkerHealthPort({ PORT: "65535" }), /between 1 and 65535/);
});

test("overrides PORT only in scanner child environment", () => {
  const original = { PORT: "8791", DASH_TOKEN: "unchanged" };
  const child = workerEnvironment(original, 8792);
  assert.equal(child.PORT, "8792");
  assert.equal(child.DASH_TOKEN, "unchanged");
  assert.equal(original.PORT, "8791");
});
