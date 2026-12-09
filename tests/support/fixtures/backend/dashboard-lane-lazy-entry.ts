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
runReadLaneWorker(new Map<string, () => Promise<unknown>>([[LAZY_READ, () => import("./dashboard-lane-lazy-read.js")]]), { navigation: [LAZY_READ] });
