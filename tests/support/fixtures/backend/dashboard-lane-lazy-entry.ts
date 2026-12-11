import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { workerData } from "node:worker_threads";
import { z } from "zod";
import "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { defineLaneRead } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { runReadLaneWorker } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-worker.js";

const LAZY_PREBUILT_AT = Symbol.for("relay.tests.lane-lazy-prebuilt-at");
const LAZY_LOADED = Symbol.for("relay.tests.lane-lazy-loaded");

export const laneLazyStatus = defineLaneRead(import.meta.url, "lane-lazy-status", { lane: "navigation", priority: "interactive", args: z.strictObject({}),
  run: () => ({ prebuilt: Reflect.get(globalThis, LAZY_PREBUILT_AT) !== undefined }) });

export const laneLazySearchStatus = defineLaneRead(import.meta.url, "lane-lazy-search-status", { lane: "search", priority: "interactive", args: z.strictObject({}),
  run: () => ({ loaded: Reflect.get(globalThis, LAZY_LOADED) === true }) });

export const LANE_LAZY_ENTRY = new URL(import.meta.url);
const LAZY_READ = import.meta.resolve("./dashboard-lane-lazy-read.js");
export const LANE_WARM_STALL_SUFFIX = ".lane-warm-stall";
export const LANE_WARM_STALLED_SUFFIX = ".lane-warm-stalled";
export const LANE_IMPORT_BARRIER_SUFFIX = ".lane-import-barrier";
export const LANE_EVALUATION_STALL_SUFFIX = ".lane-evaluation-stall";
export const LANE_EVALUATING_SUFFIX = ".lane-evaluating";
const LANE_WARM_STALL_MS = 30_000;

async function pauseImportForCheckpoint(barrier: string): Promise<void> {
  writeFileSync(join(barrier, "pending"), "");
  const deadline = performance.now() + LANE_WARM_STALL_MS;
  while (!existsSync(join(barrier, "release"))) {
    if (performance.now() > deadline) throw new Error("lane import barrier never released");
    await delay(10);
  }
  writeFileSync(join(barrier, "blocked"), "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000);
}

async function loadLazyRead(): Promise<unknown> {
  const { start: { path } } = z.object({ start: z.object({ path: z.string().min(1) }) }).parse(workerData);
  const barrier = path + LANE_IMPORT_BARRIER_SUFFIX;
  if (existsSync(barrier)) await pauseImportForCheckpoint(barrier);
  if (existsSync(path + LANE_EVALUATION_STALL_SUFFIX)) return import("./dashboard-lane-evaluating-read.js");
  if (existsSync(path + LANE_WARM_STALL_SUFFIX)) {
    writeFileSync(path + LANE_WARM_STALLED_SUFFIX, "");
    await delay(LANE_WARM_STALL_MS);
  }
  return import("./dashboard-lane-lazy-read.js");
}

runReadLaneWorker(new Map<string, () => Promise<unknown>>([[LAZY_READ, loadLazyRead]]), { navigation: [LAZY_READ] });
