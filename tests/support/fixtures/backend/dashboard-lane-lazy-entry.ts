import { z } from "zod";
import "../../../../src/backend/storage/sqlite/dashboard-background-read-worker.js";
import { defineLaneRead } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { runReadLaneWorker } from "../../../../src/backend/storage/sqlite/dashboard-read-lane-worker.js";

const LAZY_PREBUILT_AT = Symbol.for("relay.tests.lane-lazy-prebuilt-at");

export const laneLazyStatus = defineLaneRead(import.meta.url, "lane-lazy-status", { lane: "navigation", priority: "interactive", args: z.strictObject({}),
  run: () => ({ prebuilt: Reflect.get(globalThis, LAZY_PREBUILT_AT) !== undefined }) });

export const LANE_LAZY_ENTRY = new URL(import.meta.url);
runReadLaneWorker(new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("./dashboard-lane-lazy-read.js"), () => import("./dashboard-lane-lazy-read.js")],
]));
