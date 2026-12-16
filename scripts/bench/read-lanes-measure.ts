import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import type { AuthorityDatabase as StorageDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { markG2 } from "./profile-launch.js";
import { measureLaneFirstReads } from "./read-lanes-first-read.js";
import { measureKeylessInvalidations, measureModelRebuild, startModelStallSeries } from "./read-lanes-model.js";
import { runModelStartupHandoff } from "./read-lanes-startup.js";

const SETTLE_MS = 500;

export const ShapeSchema = z.enum(["A", "B"]);
export type Shape = z.infer<typeof ShapeSchema>;
export const LANES = Object.freeze({ A: ["navigation"], B: ["navigation", "search"] } as const);
const StallSeriesSchema = z.strictObject({ peakMs: z.number().nonnegative(), stalls: z.array(z.strictObject({ atMs: z.number(), delayMs: z.number() })) });
const ModelRunSchema = z.strictObject({ coldLoadMs: z.number().nonnegative(), coldStalls: StallSeriesSchema,
  rebuild: z.strictObject({ ...StallSeriesSchema.shape, rebuildMs: z.number().nonnegative(), rssAfterRebuildBytes: z.int().positive() }) });
export const RunSchema = z.strictObject({ shape: ShapeSchema, readyMs: z.number().nonnegative(), firstReads: z.record(z.string(), z.number().nonnegative()),
  rssBeforeBytes: z.int().positive(), rssReadyBytes: z.int().positive(), rssAfterReadBytes: z.int().positive(), addedRssBytes: z.int(),
  historyArchive: z.boolean(), cursorOffset: z.int().nonnegative(), timelineHighWater: z.int().nonnegative(), model: ModelRunSchema.optional() });
export type Run = z.infer<typeof RunSchema>;

async function measureReads(database: StorageDatabase, admission: RuntimeAdmission, shape: Shape, model: boolean): Promise<Run> {
  markG2("authority", shape);
  const [{ createDashboardReadHost }, { createDashboardBackgroundReader }] = await Promise.all([
    import("../../src/backend/storage/sqlite/dashboard-read-host.js"),
    import("../../src/backend/storage/sqlite/dashboard-background-read-worker.js"),
  ]);
  const history = database.history.dashboardHistory();
  if (history === database) throw new Error("read-lanes-bench-history-required: import history with the profile copy command first");
  const cursorOffset = history.history.timelineCursorOffset(), timelineHighWater = history.authority.timelineEvents.highWaterMark();
  const openHost = () => createDashboardReadHost({ admission, database, clock: systemClock, lanes: model ? [...LANES[shape], "model"] : LANES[shape],
    entry: new URL("../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url) });
  await delay(SETTLE_MS);
  const rssBeforeBytes = process.memoryUsage.rss(), started = systemClock.monotonicMs();
  const cold = startModelStallSeries();
  const lanes = openHost();
  try {
    await lanes.ready;
    await lanes.model?.whenAt(0, AbortSignal.timeout(120_000));
    markG2("ready", shape);
    const startup = model ? await runModelStartupHandoff({ history, lanes, stateRoot: admission.stateRoot }) : undefined;
    const readyMs = systemClock.monotonicMs() - started;
    markG2("handoff", shape);
    await delay(5);
    cold.stop();
    const rssReadyBytes = process.memoryUsage.rss();
    const reader = createDashboardBackgroundReader(lanes);
    const page = await reader.read({ after: 0, limit: 100, nowMs: systemClock.nowMs() });
    if (page.through !== timelineHighWater) throw new Error("read-lanes-bench-history-mismatch");
    await delay(SETTLE_MS);
    const rssAfterReadBytes = process.memoryUsage.rss();
    if (startup?.health().state === "degraded") throw new Error("read-lanes-model-startup-degraded");
    const boundary = { after: Math.max(0, cursorOffset - 3), through: timelineHighWater, limit: 100 };
    const mixed = await reader.read({ ...boundary, nowMs: systemClock.nowMs() });
    if (!isDeepStrictEqual(page.records, history.authority.timelineEvents.page({ ...boundary, after: 0 }))
      || !isDeepStrictEqual(mixed.records, history.authority.timelineEvents.page(boundary))) {
      throw new Error("read-lanes-bench-timeline-records-mismatch");
    }
    markG2("reads", shape);
    const rebuild = model ? await measureModelRebuild(lanes, join(admission.stateRoot, "state.db")) : undefined;
    markG2("rebuild", shape);
    await lanes.close();
    markG2("close", shape);
    const firstReads = await measureLaneFirstReads({ openHost, shape, history });
    markG2("first-reads", shape);
    return RunSchema.parse({ shape, readyMs, firstReads, rssBeforeBytes, rssReadyBytes, rssAfterReadBytes,
      addedRssBytes: Math.max(rssReadyBytes, rssAfterReadBytes, ...rebuild === undefined ? [] : [rebuild.rssAfterRebuildBytes]) - rssBeforeBytes,
      historyArchive: true, cursorOffset, timelineHighWater,
      ...(rebuild === undefined ? {} : { model: { coldLoadMs: readyMs, coldStalls: cold.result(), rebuild } }) });
  } finally { cold.stop(); await lanes.close(); }
}

async function withMeasureAuthority<Value>(workspace: string, run: (database: StorageDatabase, admission: RuntimeAdmission) => Promise<Value>): Promise<Value> {
  const [{ acquireRuntimeLifetimeLock }, { benchAdmission, benchAuthority }, { createCredentialStore }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = benchAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new Error("read-lanes-bench-sign-in-required: sign in to the copy and quit without signing out");
      const admission = machine.profiles.admitProfile(activeProfileId);
      try {
        const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
        using database = benchAuthority(admission, "read-lanes-bench", credentials);
        return await run(database, admission);
      } finally { admission.release(); }
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

async function measureCounts(database: StorageDatabase, admission: RuntimeAdmission) {
  const { createDashboardReadHost } = await import("../../src/backend/storage/sqlite/dashboard-read-host.js");
  const lanes = createDashboardReadHost({ database, admission, clock: systemClock, lanes: ["navigation", "model"] });
  try {
    if (lanes.model === undefined) throw new Error("read-lanes-model-missing");
    return await measureKeylessInvalidations(database, lanes.model);
  } finally { await lanes.close(); }
}

export function measure(shape: Shape, workspace: string, mode: "lanes" | "model" | "counts") {
  return withMeasureAuthority<Run | Awaited<ReturnType<typeof measureCounts>>>(workspace, (database, admission) => mode === "counts"
    ? measureCounts(database, admission) : measureReads(database, admission, shape, mode === "model"));
}
