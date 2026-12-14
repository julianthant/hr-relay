import { writeSync } from "node:fs";
import { isMainThread, workerData } from "node:worker_threads";
import { machineMonotonicMs } from "../../../rules/time/clock.js";

const data: unknown = workerData;
const enabled = isMainThread ? process.argv.includes("--seeded-workspace")
  : typeof data === "object" && data !== null && "root" in data && String(data.root).includes("relay-bench-seeded-");

export function traceWriter(phase: string, sequence: number, depth: number) {
  if (!enabled) return;
  writeSync(2, `[writer3243] ${Math.round(machineMonotonicMs())} ${isMainThread ? "main" : "writer"} ${phase} seq=${sequence} depth=${depth}\n`);
}

if (enabled) {
  let last = machineMonotonicMs();
  setInterval(() => {
    const now = machineMonotonicMs();
    if (now - last > 500) traceWriter("loop-gap-ms", 0, Math.round(now - last));
    last = now;
  }, 100).unref();
}
