import { closeSync, readSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

if (process.platform === "win32" && isMainThread) {
  const preload = process.execArgv.shift();
  if (!preload?.startsWith("--import=file:") || !/\/windows-worker-job\.[jt]s$/u.test(preload)) throw new Error("worker-job-gate-required");
  const assigned = Buffer.alloc(1);
  try {
    if (readSync(4, assigned) !== 1 || assigned[0] !== 1) throw new Error("worker-job-assignment-required");
  } finally {
    closeSync(4);
  }
}
