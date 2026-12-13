import { BroadcastChannel } from "node:worker_threads";
import { runInNewContext } from "node:vm";
import { LANES } from "../../../scripts/bench/read-lanes-measure.js";
import { provedModelStep } from "../../../src/backend/storage/sqlite/read-model/model-lane.js";
import { collectNotificationRefreshes, instrumentG4Host } from "../../../scripts/bench/read-lanes-g4-backend.js";
import { instrumentModelLaunch, instrumentNotificationRefresh, instrumentModelStep, instrumentModelRecovery, refreshProbe } from "../../../scripts/bench/read-lanes-notification-probe.js";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { expect, it } from "vitest";
import { bindG4LogPush, requireG4LogPanel } from "../../../scripts/bench/read-lanes-log-push.js";
import { bindG4WorkerExitDiagnostics, g4WorkerLogFailure, withG4WorkerDiagnostics } from "../../../scripts/bench/read-lanes-worker-diagnostics.js";
import { firstReadLaneIds, measureLaneFirstReads, summarizeFirstReads } from "../../../scripts/bench/read-lanes-first-read.js";
import { G4ClosureUnprovedError, runG4Workload, type G4WorkloadDeps } from "../../../scripts/bench/read-lanes-queue-admission.js";
import { admitG4Queue, G4AdmissionError, g4QueueDayRows } from "../../../scripts/bench/read-lanes-queue-rows.js";
import { admitG2Evidence, summarizeG4, summarizeShape } from "../../../scripts/bench/read-lanes.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { WorkerLogChannelError } from "../../../src/backend/storage/events/log-mutations.js";

const commit = "a".repeat(40);
const receipt = {
  gate: "G2", commit, profile: "development", freshCopy: true,
  shapes: [
    { shape: "A", verdict: "pass", runCount: 5, ranges: { readyMs: [2_000, 3_000], addedRssMiB: [230, 260] } },
    { shape: "B", verdict: "fail", runCount: 5, ranges: { readyMs: [5_500, 6_000], addedRssMiB: [370, 410] } },
  ],
};

const click = { start: 0, end: 400 };
const work = { start: 10, end: 550 };
const scan = { start: 20, end: 30, cached: false };
const sample = { click, search: work, calendar: work, settings: work, sse: { ...work, firstFrameMs: 500 } };
const run = {
  baseline: [{ start: 0, end: 100 }],
  uncontendedSse: [{ start: 0, end: 100, firstFrameMs: 100 }],
  contention: [sample],
  metrics: { stallMs: 20, stallSamples: 1, scans: [scan], scanFailures: 0 },
  startLoad: [0, 0, 0], endLoad: [0, 0, 0],
};

it("reports ratios above their former bounds and passes when the absolute bounds are met", () => {
  const result = summarizeG4("A", [run], admitG2Evidence(receipt, commit, "development"));
  expect(result).toMatchObject({ passesG2: true, verdict: "pass", limits: [],
    summaries: [{ p50Ratio: 4, p95Ratio: 4, sseRatio: 5, workloadOverlap: 1 }] });
});

it("names every absolute bound exceeded by a qualifying workload", () => {
  const slow = { ...run, metrics: { ...run.metrics, stallMs: 20.005 },
    contention: [{ ...sample, click: { start: 0, end: 801 }, sse: { ...sample.sse, firstFrameMs: 501 } }] };
  expect(summarizeG4("A", [slow], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "fail", limits: ["p50Ms", "p95Ms", "sseMs", "stallMs"] });
});

it("checks the delivery and publication bounds when the one-window run includes a pushed log batch", () => {
  const gate = admitG2Evidence(receipt, commit, "development");
  const pushed = { ...run, logPush: { notes: 50, deliveryMs: 500, publishMaxMs: 20 } };
  expect(summarizeG4("A", [pushed], gate)).toMatchObject({ verdict: "pass", limits: [], summaries: [{ logPush: pushed.logPush }] });
  const slow = { ...pushed, logPush: { ...pushed.logPush, deliveryMs: 501, publishMaxMs: 20.01 } };
  expect(summarizeG4("A", [slow], gate)).toMatchObject({ verdict: "fail", limits: ["logPush.deliveryMs", "logPush.publishMaxMs"] });
});

it("binds the G4 log probe to the compiled dashboard's note producer and committed-note subscriber", () => {
  const wiring = readFileSync(new URL("../../../src/backend/app/composition/dashboard/dashboard-wiring.ts", import.meta.url), "utf8");
  const loaded = transformSync(wiring, { loader: "ts", format: "esm", target: "esnext", keepNames: true }).code;
  const instrumented = bindG4LogPush(loaded, "globalThis.probe");
  expect(instrumented).toContain("globalThis.probe.registerLogPush(");
  expect(instrumented).toContain("globalThis.probe.observeLogPush(notes,");
  expect(() => transformSync(instrumented, { loader: "js", format: "esm" })).not.toThrow();
});

it("binds both G4 log probe seams in compact output without semicolons", () => {
  const loaded = [
    "const{noteWriter,stopTimeline,diagnosticRetentionTimer}=await composeDashboardTimeline({database,clock})",
    "try{listener(notes)}catch(error){projection.backgroundReadFailed(error)}",
  ].join("\n");
  const instrumented = bindG4LogPush(loaded, "globalThis.probe");
  expect(instrumented).toContain("globalThis.probe.registerLogPush(");
  expect(instrumented).toContain("globalThis.probe.observeLogPush(notes,");
  expect(() => transformSync(instrumented, { loader: "js", format: "esm" })).not.toThrow();
});

it("distinguishes a missing G4 log panel from the requested run's refusal", () => {
  expect(() => requireG4LogPanel(null)).toThrow("read-lanes-g4-log-panel-unavailable state=missing");
  expect(() => requireG4LogPanel({ state: "refused", code: "DASHBOARD_READ_FAILED" }))
    .toThrow("read-lanes-g4-log-panel-unavailable state=refused code=DASHBOARD_READ_FAILED");
  expect(() => requireG4LogPanel({ state: "refused", code: "private value" }))
    .toThrow("read-lanes-g4-log-panel-unavailable state=refused code=invalid");
  expect(requireG4LogPanel({ state: "refused", code: "DASHBOARD_READ_FAILED", retryable: true })).toBe("retry");
  expect(() => requireG4LogPanel({ state: "refused", code: "SCHEMA_INVALID", retryable: true }))
    .toThrow("read-lanes-g4-log-panel-unavailable state=refused code=SCHEMA_INVALID");
  expect(requireG4LogPanel({ state: "available" })).toBe("available");
});

it("reports the G4 worker log cause using only safe diagnostic detail", () => {
  const failure = new WorkerLogChannelError(new Error("worker-log-flush-deadline: private value"));
  const report = g4WorkerLogFailure(new AggregateError([failure], "private root message"));
  expect(report?.causes).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "WorkerLogChannelError", token: "worker-log-flush-deadline" }),
    expect.objectContaining({ name: "Error", token: "worker-log-flush-deadline" }),
  ]));
  expect(JSON.stringify(report)).not.toContain("private");
  expect(g4WorkerLogFailure(new Error("unrelated error"))).toBeUndefined();
});

const compiled = (path: string) => transformSync(readFileSync(new URL(path, import.meta.url), "utf8"),
    { loader: "ts", format: "esm", target: "esnext", minifyWhitespace: true }).code;

it.each([
  { shape: "A", expected: ["navigation", "model"] },
  { shape: "B", expected: ["navigation", "search", "model"] },
] as const)("launches the installed clone with shape $shape and the model worker", ({ shape, expected }) => {
  const runtime = compiled("../../../src/backend/app/composition/dashboard/runtime-resources.ts");
  const call = /createComposedDashboardReadHost\(\{[^}]+\}\)/u.exec(runtime)?.[0];
  const source = instrumentG4Host(compiled("../../../src/backend/storage/sqlite/dashboard-read-host.ts"), LANES[shape]);
  const setup = /const names=.*?const navigationStart=/u.exec(source)?.[0].split("const navigationStart=")[0];
  if (!call || !setup) throw new Error("missing dashboard launch");
  const started: string[] = [];
  runInNewContext(call, { admission: {}, database: {}, clock: {}, createComposedDashboardReadHost(input: unknown) {
    runInNewContext(setup, { input, owner: {}, database: {}, prepareReadLaneStart: (_owner: unknown, _database: unknown, name: string) => started.push(name) });
  } });
  expect(started).toEqual(expected);
});

it("counts a recovered change-page failure before render even when the next publication overlaps", () => {
  const replica = instrumentModelRecovery(compiled("../../../src/backend/storage/sqlite/read-model/model-replica.ts"));
  const recovery = /function recover\(replica,error\)\{.*?\}/u.exec(replica)?.[0];
  if (!recovery) throw new Error("missing recovery");
  const events: unknown[] = [];
  const probe = refreshProbe({ postMessage: (event: unknown) => { events.push(event); } });
  const input = { withProvedSource: <T>(read: () => T) => read(), send: () => {}, outbox: [] };
  probe.step(provedModelStep, { ...input, step() {
    runInNewContext(`globalThis[Symbol.for("relay.g4.refresh")]=probe;${recovery};recover({},new AuthoritySnapshotChangedError())`, { probe,
      rebuildExpired: () => false, AuthoritySnapshotChangedError: Error });
    return true;
  } });
  expect(events).toEqual(["failed"]);
  expect(() => probe.step(provedModelStep, { ...input, step() { throw new Error("change-page-read"); } })).toThrow("change-page-read");
  probe.step(provedModelStep, { ...input, outbox: [{ state: "rebuilding" }], step: () => true });
  probe.step(provedModelStep, { ...input, step: () => false });
  expect(events).toEqual(["failed", "failed", "failed"]);
  const scanFailures = events.length;
  probe.step(provedModelStep, { ...input, step() { probe.begin(); return false; },
    outbox: [{ state: "live", seq: 1, acknowledged: 1, removed: [], views: [{ key: "notifications", body: "{}", pinned: true }] }] });
  expect(events).toEqual(["failed", "failed", "failed", expect.objectContaining({ cached: false })]);
  expect(summarizeG4("A", [{ ...run, metrics: { ...run.metrics, scanFailures } }],
    admitG2Evidence(receipt, commit, "development")).verdict).toBe("inconclusive");
});

it("installs worker exit diagnostics in the compiled G4 worker launch and bootstrap", () => {
  const model = instrumentModelLaunch(compiled("../../../src/backend/storage/sqlite/dashboard-read-host.ts"));
  expect(model).toContain('lane.name === "model"');
  const refresh = instrumentNotificationRefresh(compiled("../../../src/backend/runs/projections/read-model/notification-view.ts"));
  expect(refresh).toContain('globalThis[Symbol.for("relay.g4.refresh")]');
  expect(() => transformSync(refresh, { loader: "js", format: "esm" })).not.toThrow();
  const step = instrumentModelStep(compiled("../../../src/backend/storage/sqlite/read-model/model-lane.ts"));
  expect(step).toContain('.step(provedModelStep,');
  expect(() => transformSync(step, { loader: "js", format: "esm" })).not.toThrow();
  const launch = withG4WorkerDiagnostics(compiled("../../../src/backend/app/composition/dashboard/worker-process.ts"));
  expect(launch).toMatch(/\.\.\.workerExecArgv\([^)]*\),"--import","file:[^"]+read-lanes-worker-diagnostics\.ts",/u);
  const bootstrap = bindG4WorkerExitDiagnostics(compiled("../../../src/backend/app/bootstrap/secure-env-bootstrap.ts"));
  expect(bootstrap).toContain('globalThis[Symbol.for("relay.read-lanes.g4.worker-log")](error);');
  expect(() => transformSync(bootstrap, { loader: "js", format: "esm" })).not.toThrow();
});

it("refuses overlap counts contributed by different clicks", () => {
  const outside = { start: 401, end: 901 };
  const split = { ...run, contention: [
    { ...sample, search: outside },
    { ...sample, calendar: outside },
  ] };
  expect(summarizeG4("A", [split], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "inconclusive",
      summaries: [{ overlap: { search: 1, calendar: 1, settings: 2, sse: 2 }, scanOverlap: 2, workloadOverlap: 0 }] });
});

it("drains a failed model refresh queued at the finish boundary before deciding G4", async () => {
  const worker = new BroadcastChannel("notification-refresh-finish");
  const events = new BroadcastChannel(worker.name);
  try {
    const probe = collectNotificationRefreshes(events);
    worker.onmessage = ({ data }) => {
      if (data !== "drain") return;
      worker.postMessage(scan);
      worker.postMessage("failed");
      worker.postMessage("drained");
    };
    probe.start();
    const measured = await probe.finish();
    expect(measured).toEqual({ scans: [scan], scanFailures: 1 });
    const metrics = { ...run.metrics, ...measured };
    expect(summarizeG4("A", [{ ...run, metrics }], admitG2Evidence(receipt, commit, "development")).verdict).toBe("inconclusive");
  } finally { worker.close(); events.close(); }
});

it("requires a notification model refresh to run during the shared workload interval", () => {
  const earlyScan = { start: 0, end: work.start, cached: false };
  const split = { ...run, metrics: { ...run.metrics, scans: [earlyScan, { ...scan, cached: true }] } };
  expect(summarizeG4("A", [split], admitG2Evidence(receipt, commit, "development")))
    .toMatchObject({ verdict: "inconclusive", summaries: [{ scanOverlap: 1, workloadOverlap: 0 }] });
});

const loaderIds = () => {
  const source = readFileSync(new URL("../../../src/backend/app/composition/dashboard/read-lane-entry.ts", import.meta.url), "utf8");
  return source.split("\n").flatMap(line => {
    const id = /import\.meta\.resolve\("([^"]+)"\)/u.exec(line)?.[1];
    return id === undefined ? [] : [id];
  });
};

const firstReadsAt = (ids: readonly string[], ms: number) => Object.fromEntries(ids.map(id => [id, [ms]]));

it("lists a firstReadMs range for every module read-lane-entry loads", () => {
  const ids = loaderIds();
  const result = summarizeFirstReads({ firstReads: Object.fromEntries(ids.map(id => [id, [100, 400]])) });
  expect(Object.keys(result.firstReads)).toEqual(ids);
  expect(result.firstReads[ids[0] ?? "missing"]).toEqual([100, 400]);
  expect(result.failures).toEqual([]);
  expect([...firstReadLaneIds()]).toEqual(ids);
  expect(ids).not.toContain("./notification-sources.js");
  expect(ids).not.toContain("./notification-wiring.js");
});

it.each([
  { ms: 1_000, fails: false },
  { ms: 1_001, fails: true },
])("fails a first read above 1,000 ms and names that lane ($ms ms)", ({ ms, fails }) => {
  const ids = loaderIds();
  const lane = ids[0];
  if (lane === undefined) throw new Error("read-lanes-loader-empty");
  const result = summarizeFirstReads({ firstReads: Object.fromEntries(ids.map(id => [id, [id === lane ? ms : 1_000]])) });
  expect(result.limits).toEqual({ readyMs: 5_000, addedRssMiB: 350, firstReadMs: 1_000 });
  expect(result.failures).toEqual(fails ? [lane] : []);
});

it("names only the lanes whose own samples exceed 1,000 ms", () => {
  const ids = loaderIds();
  const slow = ids[0];
  const also = ids[1];
  if (slow === undefined || also === undefined) throw new Error("read-lanes-loader-empty");
  const result = summarizeFirstReads({ firstReads: Object.fromEntries(ids.map(id => [id, id === slow ? [2_000] : id === also ? [1_000, 1_001] : [1_000]])) });
  expect(result.failures).toEqual([slow, also]);
});

const startupReads = (shape: "A" | "B") => Object.fromEntries(
  (shape === "A" ? loaderIds().slice(0, 7) : loaderIds().slice(7)).map(id => [id, 1_000]),
);
const startupRun = {
  shape: "A" as const, readyMs: 5_000, addedRssBytes: 350 * 1024 * 1024, firstReads: startupReads("A"),
  rssBeforeBytes: 1, rssReadyBytes: 1, rssAfterReadBytes: 1, historyArchive: true, cursorOffset: 0, timelineHighWater: 0,
};

it.each(["readyMs", "addedRssBytes"])("rejects an absent %s in the G2 report and accepts measured zero", field => {
  const run = { ...startupRun, readyMs: 0, addedRssBytes: 0 };
  expect(summarizeShape("A", [run]).verdict).toBe("pass");
  Reflect.deleteProperty(run, field);
  expect(() => summarizeShape("A", [run])).toThrow(field);
});

it.each(["A", "B"] as const)("rejects a missing lane in one of two shape %s runs", shape => {
  const complete = { ...startupRun, shape, firstReads: startupReads(shape) };
  const missing = shape === "A" ? "./queue.js" : "./shell.js";
  const partial = { ...complete, firstReads: { ...complete.firstReads } };
  Reflect.deleteProperty(partial.firstReads, missing);
  expect(summarizeShape(shape, [complete, complete]).verdict).toBe("pass");
  expect(() => summarizeShape(shape, [complete, partial])).toThrow(`read-lanes-first-read-missing: ${missing}`);
});

it("rejects exhausted G2 sampling", () => {
  expect(() => summarizeShape("A", [])).toThrow("read-lanes-startup-samples-missing");
});

it.each([
  { name: "at every limit", over: {}, limiters: [] },
  { name: "over ready time and added RSS", over: { readyMs: 5_001, addedRssBytes: 350 * 1024 * 1024 + 1 }, limiters: ["ready-time", "added-rss"] },
  { name: "over the first-read limit", over: { firstReads: { ...startupRun.firstReads, "./queue.js": 1_001 } }, limiters: ["first-read"] },
])("gates a shape and its G4 eligibility $name", ({ over, limiters }) => {
  const shape = summarizeShape("A", [{ ...startupRun, ...over }]);
  const passes = limiters.length === 0;
  expect(shape).toMatchObject({ verdict: passes ? "pass" : "fail", limiters });
  const gate = admitG2Evidence({ ...receipt, shapes: [shape, receipt.shapes[1]] }, commit, "development");
  expect(summarizeG4("A", [run], gate).passesG2).toBe(passes);
});

it.each([
  { shape: "A" as const, modules: 5 },
  { shape: "B" as const, modules: 3 },
])("times each shape $shape module on its own host as soon as that host is ready", async ({ shape, modules }) => {
  const hosts: string[][] = [];
  await measureLaneFirstReads({
    shape,
    history: { authority: { runs: { listPage: () => [{ envelope: { runId: "00000000-0000-4000-8000-000000000000" } }] } } },
    openHost: () => {
      const calls: string[] = [];
      hosts.push(calls);
      return {
        ready: Promise.resolve().then(() => { calls.push("ready"); }),
        read: () => { calls.push("read"); return Promise.resolve(); },
        close: () => { calls.push("close"); return Promise.resolve(); },
      };
    },
  });
  expect(hosts).toEqual(Array.from({ length: modules }, () => ["ready", "read", "close"]));
});

it("refuses a first-read report that omits a loader lane", () => {
  const ids = loaderIds();
  const missing = ids[0];
  if (missing === undefined) throw new Error("read-lanes-loader-empty");
  expect(() => summarizeFirstReads({ firstReads: firstReadsAt(ids.slice(1), 1) })).toThrow(`read-lanes-first-read-missing: ${missing}`);
});

it("admits G2 eligibility only for the current commit and a fresh copy of the selected profile", () => {
  expect(admitG2Evidence(receipt, commit, "development")).toEqual(receipt);
  expect(() => admitG2Evidence(receipt, "b".repeat(40), "development")).toThrow("read-lanes-g4-g2-commit-mismatch");
  expect(() => admitG2Evidence(receipt, commit, "staging")).toThrow("read-lanes-g4-g2-profile-mismatch");
  expect(() => admitG2Evidence({ ...receipt, freshCopy: false }, commit, "development")).toThrow(/freshCopy/u);
});

const parentId = RunIdSchema.parse("00000000-0000-4000-8000-000000000001");
const queueRow = (workflowId: string, visibility?: "inline" | "linked" | "hidden-unless-failed") =>
  ({ workflowId, parent: visibility === undefined ? null : { runId: parentId, visibility } });
const policy = { "emergency-contact": "served", "person-lookup": "served", ocr: "hidden", "ucpath-check": "assistant-only" } as const;
const days = ["2026-12-05", "2026-12-06"] as const;
const nested = [queueRow("emergency-contact"), queueRow("person-lookup", "inline")];
const read = (...perDay: (readonly ReturnType<typeof queueRow>[])[]) => () =>
  Promise.resolve(days.map((day, index) => ({ day, status: 200, queueSurfaces: perDay[index] ?? [] })));
const admit = (workflow: string, readDays: Parameters<typeof admitG4Queue>[0]["readDays"]) => admitG4Queue({ days, workflow, readDays, policy });

it("counts only the rows the selected workflow's Queue draws at its top level", () => {
  const rows = [queueRow("emergency-contact"), queueRow("person-lookup", "inline"), queueRow("person-lookup", "inline"), queueRow("person-lookup", "linked"), queueRow("ocr")];
  expect(g4QueueDayRows("2026-12-05", rows, "person-lookup", policy)).toEqual({ day: "2026-12-05", rows: 5, selected: 3, topLevel: 1 });
  expect(g4QueueDayRows("2026-12-05", rows, "emergency-contact", policy)).toEqual({ day: "2026-12-05", rows: 5, selected: 1, topLevel: 1 });
  expect(g4QueueDayRows("2026-12-05", rows, "ocr", policy)).toEqual({ day: "2026-12-05", rows: 5, selected: 1, topLevel: 0 });
});

it("refuses a G4 day whose selected workflow draws no top-level Queue row", async () => {
  await expect(admit("person-lookup", read(nested, [queueRow("person-lookup")])))
    .rejects.toThrow("read-lanes-g4-workflow-has-no-queue-rows workflow=person-lookup day=2026-12-05 rows=2 selected=1");
  await expect(admit("person-lookup", read([queueRow("person-lookup")], nested)))
    .rejects.toThrow("read-lanes-g4-workflow-has-no-queue-rows workflow=person-lookup day=2026-12-06");
  await expect(admit("emergency-contact", read([queueRow("ocr")], [queueRow("emergency-contact")])))
    .rejects.toThrow("read-lanes-g4-workflow-has-no-queue-rows workflow=emergency-contact day=2026-12-05");
});

it("refuses a G4 workflow the dashboard does not serve, even when its roots are on the wire", async () => {
  await expect(admit("ocr", read([queueRow("ocr")], [queueRow("ocr")]))).rejects.toThrow("read-lanes-g4-workflow-not-served workflow=ocr source=hidden");
  await expect(admit("ucpath-check", read())).rejects.toThrow("read-lanes-g4-workflow-not-served workflow=ucpath-check source=assistant-only");
  await expect(admit("unknown-flow", read())).rejects.toThrow("read-lanes-g4-workflow-not-served workflow=unknown-flow source=unavailable");
});

it("surfaces an HTTP refusal of a day read", async () => {
  const refused = () => Promise.resolve([{ day: days[0], status: 200, queueSurfaces: [queueRow("person-lookup")] }, { day: days[1], status: 503, queueSurfaces: [] }]);
  await expect(admit("person-lookup", refused)).rejects.toThrow("read-lanes-g4-day-read-failed day=2026-12-06 status=503");
});

type DayRows = ReadonlyMap<string, { status: number; rows: readonly ReturnType<typeof queueRow>[] }>;
const workload = (perDay: DayRows, options: { stops?: boolean; startupFailure?: Error } = {}) => {
  const events: string[] = [];
  const retained: string[] = [];
  let copies = 0;
  const deps: G4WorkloadDeps = {
    withCopy: use => { const workspace = `copy-${String(++copies)}`; return use(workspace, () => { retained.push(workspace); }); },
    admit: workspace => { events.push(`admit ${workspace}`); return Promise.resolve("profile"); },
    startBackend: workspace => {
      events.push(`backend start ${workspace}`);
      if (options.startupFailure !== undefined) return Promise.reject(options.startupFailure);
      return Promise.resolve({ origin: workspace, session: "session", stop: () => { events.push(`backend stop ${workspace}`); return Promise.resolve(options.stops !== false); } });
    },
    fetchDays: ({ origin, days: listed }) => {
      events.push(...listed.map(day => `read ${day} on ${origin}`));
      return Promise.resolve(listed.map(day => ({ day, status: perDay.get(day)?.status ?? 200, queueSurfaces: perDay.get(day)?.rows ?? [] })));
    },
  };
  const input = { days, workflow: "person-lookup", policy, runs: ["A", "B"],
    measure: (run: string, workspace: string) => { events.push(`measure ${run} on ${workspace}`); return Promise.resolve(run); } };
  return { events, retained, run: () => runG4Workload(input, deps) };
};
const rowsFor = (first: ReturnType<typeof queueRow>[], second: ReturnType<typeof queueRow>[], status = 200): DayRows =>
  new Map([[days[0], { status: 200, rows: first }], [days[1], { status, rows: second }]]);
const admissionEvents = ["admit copy-1", "backend start copy-1", "read 2026-12-05 on copy-1", "read 2026-12-06 on copy-1", "backend stop copy-1"];

it("reads both days on one admission copy that closes before measurement, then measures each run on its own other copy", async () => {
  const { events, run } = workload(rowsFor([queueRow("person-lookup")], [queueRow("person-lookup")]));
  await expect(run()).resolves.toEqual(["A", "B"]);
  expect(events).toEqual([...admissionEvents, "measure A on copy-2", "measure B on copy-3"]);
});

it("launches no measured copy when the selected workflow is inline-only on a day", async () => {
  const { events, run } = workload(rowsFor([queueRow("person-lookup")], nested));
  await expect(run()).rejects.toBeInstanceOf(G4AdmissionError);
  expect(events).toEqual(admissionEvents);
});

it("launches no measured copy when a day read is refused", async () => {
  const { events, run } = workload(rowsFor([queueRow("person-lookup")], [], 503));
  await expect(run()).rejects.toThrow("read-lanes-g4-day-read-failed day=2026-12-06 status=503");
  expect(events).toEqual(admissionEvents);
});

it("keeps the admission copy and launches no measured copy when its backend does not close", async () => {
  const { events, retained, run } = workload(rowsFor([queueRow("person-lookup")], [queueRow("person-lookup")]), { stops: false });
  await expect(run()).rejects.toThrow("read-lanes-g4-admission-closure-unproved");
  expect(events).toEqual(admissionEvents);
  expect(retained).toEqual(["copy-1"]);
});

it("keeps the admission copy when the backend fails to start and its shutdown is unconfirmed", async () => {
  const { events, retained, run } = workload(rowsFor([], []), { startupFailure: new G4ClosureUnprovedError("read-lanes-g4-admission-closure-unproved") });
  await expect(run()).rejects.toThrow("read-lanes-g4-admission-closure-unproved");
  expect(events).toEqual(["admit copy-1", "backend start copy-1"]);
  expect(retained).toEqual(["copy-1"]);
});

it("does not retain the admission copy when the backend fails to start and stops cleanly", async () => {
  const { events, retained, run } = workload(rowsFor([], []), { startupFailure: new Error("read-lanes-g4-admission-sign-in-refused") });
  await expect(run()).rejects.toThrow("read-lanes-g4-admission-sign-in-refused");
  expect(events).toEqual(["admit copy-1", "backend start copy-1"]);
  expect(retained).toEqual([]);
});
