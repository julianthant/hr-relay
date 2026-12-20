import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { summarize } from "../../../scripts/bench/queue-day.js";

const run = { day: "2026-08-03", dayRuns: 40, timelineHighWater: 9000, laneReadyMs: 900, coldFoldMs: 700, foldBeforeReady: true, laneDayBuilt: true, failedResponses: 0,
  laneBuildMs: 60, requestThreadBuildMs: 50, stampMs: [0.2, 0.3], sse: [{ wallMs: 70, stallMs: 4 }], get: [{ wallMs: 65, stallMs: 3 }], bodyBytes: 120_000,
  phases: { requestThread: { foldMs: 700, buildMs: 50, serializeMs: 2 }, laneReadPathHere: { foldMs: 690, buildMs: 51, serializeMs: 2 }, laneWorkerAndTransferMs: 7 } };

it("passes a run inside every G1 bound and reports the ranges it measured", () => {
  expect(summarize([run, { ...run, laneBuildMs: 64 }])).toMatchObject({ verdict: "pass", limiters: [], runCount: 2,
    ranges: { sseStallMs: [4, 4], getStallMs: [3, 3], laneBuildRatio: [1.2, 1.28], stampMs: [0.2, 0.3] },
    phases: { requestThreadBuildMs: [50, 50], laneReadPathHereBuildMs: [51, 51], laneWorkerAndTransferMs: [7, 7] } });
});

it("names each bound a run misses", () => {
  const slow = { ...run, laneBuildMs: 80, foldBeforeReady: false, sse: [{ wallMs: 90, stallMs: 25 }], get: [{ wallMs: 80, stallMs: 21 }] };
  expect(summarize([run, slow])).toMatchObject({ verdict: "fail", limiters: ["sse-stall", "get-stall", "lane-build-ratio", "fold-after-ready"] });
});

it("fails a run whose first lane read reused a cached day instead of building it", () => {
  expect(summarize([run, { ...run, laneDayBuilt: false }])).toMatchObject({ verdict: "fail", limiters: ["lane-day-cached"] });
});

it("fails a run with a refused response, and counts only the responses that succeeded", () => {
  const refused = { ...run, failedResponses: 1, get: [{ wallMs: 65, stallMs: 3 }] };
  expect(summarize([run, refused])).toMatchObject({ verdict: "fail", limiters: ["failed-responses"], ranges: { getStallMs: [3, 3] } });
  expect(summarize([{ ...run, get: [] }])).toMatchObject({ verdict: "fail", limiters: ["failed-responses"] });
});

it("fails a run whose navigation lane was not ready within the design's 5 s", () => {
  expect(summarize([{ ...run, laneReadyMs: 5001 }])).toMatchObject({ verdict: "fail", limiters: ["lane-ready"] });
});

it("validates five refused GETs before closing the hub, server and lane", async () => {
  const events: string[] = [];
  const close = (name: string) => () => { events.push(name); };
  const day = run.day;
  const today = Object.defineProperty({}, "queueSurfaces", { get() {
    events.push("validate");
    return [];
  } });
  const history = { authority: { timelineEvents: { highWaterMark: () => 0 } }, withAuthorityReadSnapshot: (read: () => unknown) => read() };
  const profile = { stateRoot: "copy", release: close("profile") };
  vi.doMock("../../../scripts/bench/profile-clone.js", () => ({
    runReadBenchOnClone: (_profile: string, _entry: string, read: (workspace: string) => Promise<void>) => read("copy"),
  }));
  vi.doMock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({ acquireRuntimeLifetimeLock: () => ({ close: close("lock") }) }));
  vi.doMock("../../../scripts/bench/bench-store.js", () => ({ benchAuthority: () => ({ history: { dashboardHistory: () => history }, close: close("database") }),
    benchLane: () => ({ history, native: { close: vi.fn(), changes: { capturedChangeKey: () => ({ changeLogSeq: 0 }) } } }), benchAdmission: () => ({
    readProfileRegistry: () => ({ activeProfileId: "fixture" }), profiles: { admitProfile: () => profile }, release: close("machine"),
  }) }));
  vi.doMock("../../../src/backend/storage/configuration/credential-store.js", () => ({ createCredentialStore: vi.fn() }));
  vi.doMock("../../../src/backend/storage/sqlite/dashboard-read-host.js", () => ({ createDashboardReadHost: () => ({ close: close("lane"), model: { whenAt: vi.fn() } }) }));
  vi.doMock("../../../src/backend/app/composition/dashboard/queue.js", () => ({
    createOperatorProjection: () => ({ ingestAuthority: vi.fn(), ingestFromTimeline: vi.fn(), buildDashboardDayWire: () => today,
      requestDashboardDay: () => ({ facts: { position: 1, built: true } }), position: () => 1, stampDay: vi.fn() }),
    createQueueView: () => () => ({ value: {} }),
  }));
  vi.doMock("../../../src/backend/storage/sqlite/read-model/model-entities.js", () => ({
    startColdModel: () => ({ runs: new Map(), archived: new Map() }), readColdModelPage: () => ({ rows: [], archive: [], next: undefined }),
  }));
  vi.doMock("../../../src/backend/storage/sqlite/read-lane-admission.js", () => ({
    admitReadLane: () => ({ start: { stateRoot: "copy" }, admission: { release: vi.fn() }, withProvedSource: (read: () => unknown) => read() }),
    prepareReadLaneStart: vi.fn(),
  }));
  vi.doMock("../../../src/backend/app/composition/dashboard/queue-summaries.js", () => ({ composeQueueSummaries: () => ({}) }));
  vi.doMock("../../../src/backend/app/composition/dashboard/notification-wiring.js", () => ({ composeNotificationReads: () => ({}) }));
  vi.doMock("../../../src/backend/runs/lifecycle/run-record-service.js", () => ({ RunRecordService: class {
    read = vi.fn(); list = vi.fn(); withRunTreeSnapshot = vi.fn();
  } }));
  vi.doMock("../../../src/backend/storage/sqlite/transaction-history.js", () => ({ createTransactionHistory: vi.fn() }));
  vi.doMock("../../../src/backend/app/registries/workflow-registry.js", () => ({ READABLE_WORKFLOW_MODULES: [], DESCRIPTORS: [], descriptorSetHash: vi.fn() }));
  vi.doMock("../../../src/backend/transports/http/subscriptions/dashboard-stream.js", () => ({ createDashboardStreamHub: () => ({ close: close("hub") }) }));
  vi.doMock("../../../src/backend/transports/http/routes/queue.js", () => ({ registerQueueRoutes: vi.fn() }));
  vi.doMock("../../../src/backend/transports/http/routes/shell.js", () => ({ registerShellRoutes: vi.fn() }));
  vi.doMock("node:http", () => ({ createServer: () => ({
    once: vi.fn(), listen: (_options: unknown, ready: () => void) => ready(), address: () => ({ port: 1234 }),
    close: (done: () => void) => {
      events.push("server");
      done();
    },
  }) }));
  vi.doMock("@hono/node-server", () => ({ getRequestListener: vi.fn() }));
  vi.stubGlobal("fetch", (url: string) => {
    if (url.includes("/events/")) return new Response(`data: {"type":"snapshot","payload":{"day":"${day}"}}\n\n`);
    events.push("refused");
    return new Response("", { status: 403 });
  });
  const argv = process.argv;
  vi.stubEnv("RELAY_RUNTIME_PROFILE", "development");
  try {
    vi.resetModules();
    process.argv = [process.execPath, fileURLToPath(new URL("../../../scripts/bench/queue-day.ts", import.meta.url)), "development", "--runs", "1", "--day", day];
    await expect(import("../../../scripts/bench/queue-day.js")).rejects.toThrow(/bodyBytes/u);
    expect(events).toEqual([...Array<string>(5).fill("refused"), "validate", "hub", "server", "lane", "database", "profile", "machine", "lock"]);
  } finally {
    process.argv = argv;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
