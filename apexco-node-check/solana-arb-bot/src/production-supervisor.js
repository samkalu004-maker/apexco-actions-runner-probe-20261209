#!/usr/bin/env node
import { spawn } from "node:child_process";
import { resolveWorkerHealthPort, workerEnvironment } from "./runtime-ports.js";

const index = new URL("./index.js", import.meta.url);
const shutdownGraceMs = Number(process.env.APEXCO_WORKER_SHUTDOWN_GRACE_MS || 10_000);
const maxRestartDelayMs = 30_000;
const children = new Map();
let shuttingDown = false;

function startChild(name, args, childEnv = process.env) {
  if (shuttingDown) return;
  const child = spawn(process.execPath, args, {
    cwd: new URL("../../", import.meta.url),
    env: childEnv,
    stdio: "inherit",
  });
  const state = { child, failures: children.get(name)?.failures || 0, restartTimer: null };
  children.set(name, state);
  console.info("[supervisor] started " + name + " pid=" + child.pid);

  child.once("error", (error) => {
    console.error("[supervisor] " + name + " spawn error: " + String(error?.message || error));
  });
  child.once("exit", (code, signal) => {
    if (children.get(name)?.child !== child) return;
    console.warn("[supervisor] " + name + " exited code=" + code + " signal=" + signal);
    if (shuttingDown) return;
    state.failures += 1;
    const delay = Math.min(1000 * (2 ** Math.min(state.failures - 1, 5)), maxRestartDelayMs);
    console.warn("[supervisor] restarting " + name + " in " + delay + "ms");
    state.restartTimer = setTimeout(() => startChild(name, args), delay);
    children.set(name, state);
  });
}

function stopAll(signal = "SIGTERM") {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info("[supervisor] stopping child services");
  for (const [name, state] of children) {
    if (state.restartTimer) clearTimeout(state.restartTimer);
    if (state.child && state.child.exitCode === null && !state.child.killed) {
      console.info("[supervisor] sending " + signal + " to " + name);
      state.child.kill(signal);
    }
  }
  const forceTimer = setTimeout(() => {
    for (const state of children.values()) {
      if (state.child && state.child.exitCode === null) state.child.kill("SIGKILL");
    }
  }, shutdownGraceMs);
  forceTimer.unref();
  Promise.all([...children.values()].map(({ child }) => child && child.exitCode === null
    ? new Promise((resolve) => child.once("exit", resolve))
    : Promise.resolve()))
    .finally(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
}

// Render exposes one public HTTP port. The dashboard binds PORT; the scanner's
// liveness endpoint moves to an additional private port so both processes can
// run in this service without fighting for the same socket.
const workerHealthPort = resolveWorkerHealthPort();
startChild("solana-monitor-worker", [index.pathname, "worker"], workerEnvironment(process.env, workerHealthPort));

if (process.env.DASH_TOKEN) {
  startChild("authenticated-dashboard", [index.pathname, "dashboard-remote"]);
} else {
  console.error("[supervisor] dashboard not started: DASH_TOKEN is missing; monitor process remains active");
}

// CEX feeds and the legacy agent cluster are outside the Solana-only release.
// Do not let inherited environment flags start those processes.
console.info("[supervisor] CEX feeds and agent cluster disabled by Solana-only release policy");

process.once("SIGINT", () => stopAll("SIGINT"));
process.once("SIGTERM", () => stopAll("SIGTERM"));
