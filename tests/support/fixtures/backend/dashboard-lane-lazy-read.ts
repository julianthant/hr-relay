import { z } from "zod";
import { defineLaneRead } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../src/rules/time/clock.js";

const LAZY_PREBUILT_AT = Symbol.for("relay.tests.lane-lazy-prebuilt-at");
Reflect.set(globalThis, Symbol.for("relay.tests.lane-lazy-loaded"), true);

export const laneLazyPrebuilt = defineLaneRead(import.meta.url, "lane-lazy-prebuilt", { lane: "navigation", priority: "interactive", args: z.strictObject({}),
  prebuild() { Reflect.set(globalThis, LAZY_PREBUILT_AT, systemClock.nowMs()); },
  run: () => ({ prebuiltAt: z.number().nullable().parse(Reflect.get(globalThis, LAZY_PREBUILT_AT) ?? null) }) });
