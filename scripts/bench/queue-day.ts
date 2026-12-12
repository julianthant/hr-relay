import { strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { runReadBenchOnClone } from "./profile-clone.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import type { DashboardApp } from "../../src/backend/transports/http/routes/api-types.js";

const STALL_LIMIT_MS = 20, BUILD_RATIO_LIMIT = 1.3, READY_LIMIT_MS = 5000;
const SAMPLES = 5, SETTLE_MS = 300;
const CopyProfileSchema = z.enum(["staging", "development"]);
const SampleSchema = z.strictObject({ wallMs: z.number().nonnegative(), stallMs: z.number().nonnegative() });
const BuildPhasesSchema = z.strictObject({ foldMs: z.number().nonnegative(), buildMs: z.number().nonnegative(), serializeMs: z.number().nonnegative() });
const PhasesSchema = z.strictObject({ requestThread: BuildPhasesSchema, laneReadPathHere: BuildPhasesSchema, laneWorkerAndTransferMs: z.number() });
const RunSchema = z.strictObject({
  day: z.iso.date(), dayRuns: z.int().nonnegative(), timelineHighWater: z.int().nonnegative(),
  laneReadyMs: z.number().nonnegative(), coldFoldMs: z.number().nonnegative(), foldBeforeReady: z.boolean(),
  laneDayBuilt: z.boolean(), failedResponses: z.int().nonnegative(),
  laneBuildMs: z.number().nonnegative(), requestThreadBuildMs: z.number().nonnegative(),
  stampMs: z.array(z.number().nonnegative()), sse: z.array(SampleSchema), get: z.array(SampleSchema), bodyBytes: z.int().positive(),
  phases: PhasesSchema,
});
type Run = z.infer<typeof RunSchema>;

async function stalled<T>(work: () => Promise<T>): Promise<{ result: T; wallMs: number; stallMs: number }> {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const started = performance.now();
  const result = await work();
  const wallMs = performance.now() - started;
  await delay(2);
  histogram.disable();
  return { result, wallMs, stallMs: histogram.max / 1e6 };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("queue-day-bench-listen"));
      else resolve(address.port);
    });
  });
}

async function queueDependencies() {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const { acquireEntrypointAdmission } = await import("../../src/backend/storage/admission/bootstrap-admission.js");
  const { createCredentialStore } = await import("../../src/backend/storage/configuration/credential-store.js");
  const { AuthorityDatabase } = await import("../../src/backend/storage/sqlite/authority-database.js");
  const { createDashboardReadHost } = await import("../../src/backend/storage/sqlite/dashboard-read-host.js");
  const { createOperatorProjection, queueDayRead } = await import("../../src/backend/app/composition/dashboard/queue.js");
  const { admitReadLane, openReadLane, prepareReadLaneStart, readLaneLogSources } = await import("../../src/backend/storage/sqlite/read-lane-admission.js");
  const { composeQueueSummaries } = await import("../../src/backend/app/composition/dashboard/queue-summaries.js");
  const { composeNotificationReads } = await import("../../src/backend/app/composition/dashboard/notification-wiring.js");
  const { RunRecordService } = await import("../../src/backend/runs/lifecycle/run-record-service.js");
  const { createTransactionHistory } = await import("../../src/backend/storage/sqlite/transaction-history.js");
  const { READABLE_WORKFLOW_MODULES, DESCRIPTORS, descriptorSetHash } = await import("../../src/backend/app/registries/workflow-registry.js");
  const { createDashboardStreamHub } = await import("../../src/backend/transports/http/subscriptions/dashboard-stream.js");
  const { registerQueueRoutes } = await import("../../src/backend/transports/http/routes/queue.js");
  const { registerShellRoutes } = await import("../../src/backend/transports/http/routes/shell.js");
  const { Hono } = await import("hono");
  const { getRequestListener } = await import("@hono/node-server");
  const { systemIdFactory } = await import("../../src/rules/identity/identifiers.js");
  return { acquireRuntimeLifetimeLock, acquireEntrypointAdmission, createCredentialStore, AuthorityDatabase,
    createDashboardReadHost, createOperatorProjection, queueDayRead, admitReadLane, openReadLane, prepareReadLaneStart, readLaneLogSources, composeQueueSummaries,
    composeNotificationReads, RunRecordService, createTransactionHistory, READABLE_WORKFLOW_MODULES, DESCRIPTORS, descriptorSetHash, createDashboardStreamHub,
    registerQueueRoutes, registerShellRoutes, Hono, getRequestListener, systemIdFactory };
}

type QueueDependencies = Awaited<ReturnType<typeof queueDependencies>>;
type QueueStore = { admission: ReturnType<QueueDependencies["acquireEntrypointAdmission"]>; database: ReturnType<QueueDependencies["AuthorityDatabase"]["open"]> };

async function measure(workspace: string, lockPort: number, requestedDay: string | undefined): Promise<Run> {
  const deps = await queueDependencies();
  const { acquireRuntimeLifetimeLock, acquireEntrypointAdmission, createCredentialStore, AuthorityDatabase } = deps;
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  try {
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new Error("queue-day-bench-sign-in-required: sign in to the copy and quit without signing out");
      const admission = machine.profiles.admitProfile(activeProfileId);
      return await measureProfile(admission);
    } finally { machine.release(); }
  } finally { await lock.close(); }
  async function measureProfile(admission: QueueStore["admission"]) {
    try {
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      const database = AuthorityDatabase.open(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 5000,
        migrationOwner: "queue-day-bench" }, systemClock, undefined, undefined, undefined, credentials);
      try { return await compareReads(deps, { admission, database }, requestedDay); } finally { database.close(); }
    } finally { admission.release(); }
  }
}

function projectionOptions(deps: QueueDependencies, { database, admission }: QueueStore) {
  const { READABLE_WORKFLOW_MODULES, RunRecordService, systemIdFactory, composeQueueSummaries,
    descriptorSetHash, DESCRIPTORS, createTransactionHistory, composeNotificationReads } = deps;
  const history = database.history.dashboardHistory();
  if (history === database) throw new Error("queue-day-bench-history-required: import history with the profile copy command first");
  const descriptors = { resolve: (id: string) => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)?.descriptor };
  const reader = new RunRecordService({ database: history, clock: systemClock, ids: systemIdFactory,
    publishQueued: () => { throw new Error("queue-day-bench-read-only"); }, resolveDescriptor: descriptors.resolve });
  const servedReader = { read: reader.read.bind(reader), list: reader.list.bind(reader), withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
    summaries: { ...composeQueueSummaries(history), activity: () => { throw new Error("queue-day-bench-activity-unserved"); } } };
  const appVersion = z.object({ version: z.string() }).parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))).version;
  return { database: history, stateRoot: admission.stateRoot, clock: systemClock, appVersion,
    descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)), ledger: createTransactionHistory(history.authority),
    descriptors, reader: servedReader, listNotifications: composeNotificationReads(database, history).list, workerMembers: () => [] };
}

function laneReadPath(deps: QueueDependencies, { admission, database }: QueueStore, readDay: string): z.infer<typeof BuildPhasesSchema> {
  const { admitReadLane, prepareReadLaneStart, openReadLane, readLaneLogSources, queueDayRead } = deps;
  const lane = admitReadLane(prepareReadLaneStart(admission, database, "navigation"));
  try {
    const opened = openReadLane(lane, 5000);
    try {
      const retain = () => { throw new Error("queue-day-bench-retain-unserved"); };
      const context = { start: lane.start, native: opened.native, history: opened.history, nowMs: systemClock.nowMs(),
        processFacts: { workers: [], startupPending: [] }, snapshotAt: () => {}, retain, logs: readLaneLogSources(lane.start, 5000, retain) };
      const inSnapshot = <T>(read: () => T): T => opened.history.withAuthorityReadSnapshot(() => lane.withProvedSource(read));
      const folding = performance.now();
      inSnapshot(() => queueDayRead.warm?.(context));
      const foldMs = performance.now() - folding;
      try { inSnapshot(() => queueDayRead.prebuild?.(context)); } catch (error) { void error; }
      const building = performance.now();
      const body = inSnapshot(() => queueDayRead.run(context, queueDayRead.args.parse({ day: readDay })));
      const buildMs = performance.now() - building;
      const serializing = performance.now();
      JSON.stringify(body);
      return { foldMs, buildMs, serializeMs: performance.now() - serializing };
    } finally { opened.native.close(); }
  } finally { lane.admission.release(); }
}

async function compareReads(deps: QueueDependencies, store: QueueStore, requestedDay: string | undefined) {
  const { createOperatorProjection, createDashboardReadHost } = deps;
  const { admission, database } = store;
  const options = projectionOptions(deps, store);
  const folding = performance.now();
  const local = createOperatorProjection(options);
  local.ingestAuthority();
  local.ingestFromTimeline();
  const coldFoldMs = performance.now() - folding;
  const day = requestedDay ?? busiestDay(local);
  const building = performance.now();
  const today = local.buildDashboardDayWire(day);
  const requestThreadBuildMs = performance.now() - building;
  const serializing = performance.now();
  JSON.stringify(today);
  const requestThread = { foldMs: coldFoldMs, buildMs: requestThreadBuildMs, serializeMs: performance.now() - serializing };
  const timelineHighWater = options.database.authority.timelineEvents.highWaterMark();
  const laneReadPathHere = laneReadPath(deps, store, day);
  await delay(SETTLE_MS);
  const booting = performance.now();
  const lanes = createDashboardReadHost({ admission, database, clock: systemClock, lanes: ["navigation"],
    entry: new URL("../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url) });
  try {
    await lanes.ready;
    const laneReadyMs = performance.now() - booting;
    const main = createOperatorProjection({ ...options, readLanes: lanes });
    main.ingestAuthority();
    main.ingestFromTimeline();
    const reading = performance.now();
    const first = await main.requestDashboardDay(day);
    const laneBuildMs = performance.now() - reading;
    strictEqual(first.facts.position, main.position(), "queue-day-bench-authority-fold-mismatch");
    const foldBeforeReady = laneBuildMs < coldFoldMs;
    const laneDayBuilt = first.facts.built;
    const stampMs: number[] = [];
    for (let index = 0; index < SAMPLES; index++) {
      const stamping = performance.now();
      main.stampDay(day, first, first.dispatchCursor);
      stampMs.push(performance.now() - stamping);
    }
    return await sampleRoutes(deps, main, day, served => {
      const laneWorkerAndTransferMs = laneBuildMs - laneReadPathHere.buildMs - laneReadPathHere.serializeMs;
      return RunSchema.parse({ day, dayRuns: today.queueSurfaces.length, timelineHighWater, laneReadyMs, coldFoldMs, foldBeforeReady, laneDayBuilt,
        laneBuildMs, requestThreadBuildMs, stampMs, ...served, phases: { requestThread, laneReadPathHere, laneWorkerAndTransferMs } });
    });
  } finally { await lanes.close(); }
}

async function sampleRoutes(deps: QueueDependencies, main: ReturnType<QueueDependencies["createOperatorProjection"]>, day: string,
  validate: (served: Pick<Run, "failedResponses" | "get" | "sse" | "bodyBytes">) => Run) {
  const { createDashboardStreamHub, Hono, registerQueueRoutes, registerShellRoutes, getRequestListener } = deps;
  const hub = createDashboardStreamHub({ projection: main, backfillGaps: { detected: () => Promise.reject(new Error("queue-day-bench-gap")) } });
  const app: DashboardApp = new Hono();
  registerQueueRoutes(app, { startPlans: {} as Parameters<typeof registerQueueRoutes>[1]["startPlans"], queue: { day: (requested, request) => main.servedDashboardDay(requested, { signal: request.signal }) } });
  registerShellRoutes(app, { bootstrap: {} as Parameters<typeof registerShellRoutes>[1]["bootstrap"],
    search: {} as Parameters<typeof registerShellRoutes>[1]["search"], hub });
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  const port = await listen(server);
  try {
    const get: Run["get"] = [], sse: Run["sse"] = [];
    let bodyBytes = 0, failedResponses = 0;
    for (let index = 0; index < SAMPLES; index++) {
      const served = await stalled(() => getDay(`http://127.0.0.1:${String(port)}/api/v1/dashboard?day=${day}`, day));
      if (served.result === undefined) failedResponses += 1;
      else { bodyBytes = served.result; get.push({ wallMs: served.wallMs, stallMs: served.stallMs }); }
      const streamed = await stalled(() => streamSnapshot(`http://127.0.0.1:${String(port)}/events/v1?topics=dashboard-day:${day}`, day));
      if (streamed.result) sse.push({ wallMs: streamed.wallMs, stallMs: streamed.stallMs });
      else failedResponses += 1;
    }
    return validate({ failedResponses, sse, get, bodyBytes });
  } finally { hub.close(); await new Promise(resolve => server.close(resolve)); }
}

async function getDay(url: string, day: string): Promise<number | undefined> {
  const response = await fetch(url);
  const body = await response.text();
  if (response.status !== 200 || response.headers.get("etag") === null) return undefined;
  const parsed = z.object({ day: z.string() }).safeParse(JSON.parse(body));
  return parsed.success && parsed.data.day === day ? Buffer.byteLength(body) : undefined;
}

async function streamSnapshot(url: string, day: string): Promise<boolean> {
  const response = await fetch(url);
  const reader = response.body?.getReader();
  if (response.status !== 200 || reader === undefined) return false;
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const frame = /data: (\{"type":"snapshot"[^\n]*)\n\n/u.exec(text);
      if (frame !== null) return z.object({ payload: z.object({ day: z.string() }) }).safeParse(JSON.parse(frame[1] ?? "")).data?.payload.day === day;
      if (/"type":"reset-required"/u.test(text)) return false;
      const chunk = await reader.read();
      if (chunk.done) return false;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally { await reader.cancel(); }
}

function busiestDay(projection: { buildDashboardDayWire(day: string): { monthCounts: readonly { day: string; count: number }[] } }): string {
  let best: { day: string; count: number } | undefined;
  const now = new Date(systemClock.nowMs());
  for (let back = 0; back < 12; back++) {
    const month = new Date(now.getFullYear(), now.getMonth() - back, 1);
    const day = `${String(month.getFullYear())}-${String(month.getMonth() + 1).padStart(2, "0")}-01`;
    for (const count of projection.buildDashboardDayWire(day).monthCounts) if (best === undefined || count.count > best.count) best = count;
  }
  if (best === undefined) throw new Error("queue-day-bench-no-runs");
  return best.day;
}

export function summarize(runs: readonly Run[]) {
  const all = (select: (run: Run) => readonly number[]) => runs.flatMap(select);
  const range = (values: readonly number[]) => [Math.min(...values), Math.max(...values)];
  const sseStall = all(run => run.sse.map(sample => sample.stallMs)), getStall = all(run => run.get.map(sample => sample.stallMs));
  const ratios = runs.map(run => run.laneBuildMs / run.requestThreadBuildMs);
  const limiters = [
    ...(runs.some(run => !run.laneDayBuilt) ? ["lane-day-cached"] : []),
    ...(runs.some(run => run.failedResponses > 0 || run.get.length === 0 || run.sse.length === 0) ? ["failed-responses"] : []),
    ...(runs.some(run => run.laneReadyMs > READY_LIMIT_MS) ? ["lane-ready"] : []),
    ...(Math.max(...sseStall) > STALL_LIMIT_MS ? ["sse-stall"] : []),
    ...(Math.max(...getStall) > STALL_LIMIT_MS ? ["get-stall"] : []),
    ...(Math.max(...ratios) > BUILD_RATIO_LIMIT ? ["lane-build-ratio"] : []),
    ...(runs.some(run => !run.foldBeforeReady) ? ["fold-after-ready"] : []),
  ];
  return { verdict: limiters.length === 0 ? "pass" : "fail", limiters, runCount: runs.length,
    ranges: { sseStallMs: range(sseStall), getStallMs: range(getStall), laneBuildRatio: range(ratios), laneBuildMs: range(runs.map(run => run.laneBuildMs)),
      requestThreadBuildMs: range(runs.map(run => run.requestThreadBuildMs)), laneReadyMs: range(runs.map(run => run.laneReadyMs)),
      coldFoldMs: range(runs.map(run => run.coldFoldMs)), stampMs: range(all(run => run.stampMs)),
      sseWallMs: range(all(run => run.sse.map(sample => sample.wallMs))), getWallMs: range(all(run => run.get.map(sample => sample.wallMs))) },
    phases: { requestThreadBuildMs: range(runs.map(run => run.phases.requestThread.buildMs)), requestThreadSerializeMs: range(runs.map(run => run.phases.requestThread.serializeMs)),
      laneReadPathHereFoldMs: range(runs.map(run => run.phases.laneReadPathHere.foldMs)), laneReadPathHereBuildMs: range(runs.map(run => run.phases.laneReadPathHere.buildMs)),
      laneReadPathHereSerializeMs: range(runs.map(run => run.phases.laneReadPathHere.serializeMs)),
      laneWorkerAndTransferMs: range(runs.map(run => run.phases.laneWorkerAndTransferMs)) },
    limits: { stallMs: STALL_LIMIT_MS, laneBuildRatio: BUILD_RATIO_LIMIT, laneReadyMs: READY_LIMIT_MS } };
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { runs: { type: "string", default: "3" }, day: { type: "string" } } });
  const [profile] = z.tuple([CopyProfileSchema]).parse(positionals);
  const day = values.day === undefined ? undefined : z.iso.date().parse(values.day);
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const count = z.coerce.number().int().min(1).max(10).parse(values.runs);
  await runReadBenchOnClone(profile, entryPath, async workspace => {
    const runs: Run[] = [];
    for (let index = 0; index < count; index++) runs.push(await measure(workspace, 0, day));
    const report = { gate: "G1", runtime: "tsx (the dashboard:prod backend loader)", node: process.version, profile,
      commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(), host: { cpus: availableParallelism(), loadavg: loadavg() },
      summary: summarize(runs), runs };
    const path = join(process.cwd(), `queue-day-g1-${new Date(systemClock.nowMs()).toISOString().replaceAll(":", "-")}.json`);
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    process.stdout.write(`${JSON.stringify(report.summary, null, 2)}\nwrote ${path}\n`);
  });
}
