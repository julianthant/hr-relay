import { beforeEach, expect, it, vi } from "vitest";
import { measure } from "../../../scripts/bench/read-lanes-measure.js";

const bench = vi.hoisted(() => {
  const events: string[] = [];
  const state = { cookie: 1, stores: 0, refuseReopen: false, failFirstReads: false };
  const firstReadHosts: { store: number; startupCookie: number; storeCookie: number; lanes: readonly string[] }[] = [];
  function openStore() {
    if (state.refuseReopen && state.stores === 1) throw new Error("reopen-refused");
    const id = ++state.stores, startupCookie = state.cookie;
    events.push(`open ${String(id)}`);
    const history = { history: { timelineCursorOffset: () => 0 }, authority: { timelineEvents: { highWaterMark: () => 0, page: () => [] } } };
    const close = () => { events.push(`close ${String(id)}`); };
    return { id, startupCookie, history: { dashboardHistory: () => history }, close, [Symbol.dispose]: close };
  }
  return { events, state, firstReadHosts, openStore };
});
type Store = ReturnType<typeof bench.openStore>;

vi.mock("node:timers/promises", async importOriginal => ({ ...await importOriginal<typeof import("node:timers/promises")>(), setTimeout: async () => undefined }));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({
  acquireRuntimeLifetimeLock: async () => ({ close: async () => { bench.events.push("unlock"); } }),
}));
vi.mock("../../../src/backend/storage/configuration/credential-store.js", () => ({ createCredentialStore: () => ({}) }));
vi.mock("../../../scripts/bench/bench-store.js", () => ({
  benchAuthority: bench.openStore,
  benchAdmission: () => ({ readProfileRegistry: () => ({ activeProfileId: "bench" }), release: () => undefined,
    profiles: { admitProfile: () => ({ stateRoot: "/bench", release: () => { bench.events.push("release"); } }) } }),
}));
vi.mock("../../../src/backend/storage/sqlite/dashboard-read-host.js", () => ({
  createDashboardReadHost: ({ database, lanes }: { database: Store; lanes: readonly string[] }) => ({ database, lanes, ready: Promise.resolve(),
    model: { whenAt: async () => undefined }, close: async () => undefined }),
}));
vi.mock("../../../src/backend/storage/sqlite/dashboard-background-read-worker.js", () => ({
  createDashboardBackgroundReader: () => ({ read: async () => ({ through: 0, records: [] }) }),
}));
vi.mock("../../../scripts/bench/read-lanes-startup.js", () => ({ runModelStartupHandoff: async () => ({ health: () => ({ state: "live" }) }) }));
vi.mock("../../../scripts/bench/read-lanes-model.js", () => ({
  measureKeylessInvalidations: vi.fn(),
  startModelStallSeries: () => ({ stop: () => undefined, result: () => ({ peakMs: 0, stalls: [] }) }),
  measureModelRebuild: async () => {
    bench.state.cookie += 1;
    bench.events.push("rebuild");
    return { peakMs: 0, stalls: [], rebuildMs: 1, rssAfterRebuildBytes: 1 };
  },
}));
vi.mock("../../../scripts/bench/read-lanes-first-read.js", () => ({
  measureLaneFirstReads: async ({ openHost }: { openHost: () => { database: Store; lanes: readonly string[] } }) => {
    bench.events.push("first reads");
    const { database, lanes } = openHost();
    bench.firstReadHosts.push({ store: database.id, startupCookie: database.startupCookie, storeCookie: bench.state.cookie, lanes });
    if (bench.state.failFirstReads) throw new Error("first-read-failed");
    return { probe: 1 };
  },
}));

beforeEach(() => {
  bench.events.length = 0;
  bench.firstReadHosts.length = 0;
  Object.assign(bench.state, { cookie: 1, stores: 0, refuseReopen: false, failFirstReads: false });
});

it.each([
  ["A", ["navigation", "model"]],
  ["B", ["navigation", "search", "model"]],
] as const)("starts seeded shape %s first-read hosts from the schema version the rebuild left", async (shape, lanes) => {
  await expect(measure(shape, "/bench", "model")).resolves.toMatchObject({ shape, firstReads: { probe: 1 } });
  expect(bench.firstReadHosts).toEqual([{ store: 2, startupCookie: 2, storeCookie: 2, lanes }]);
  expect(bench.events).toEqual(["open 1", "rebuild", "close 1", "open 2", "first reads", "close 2", "release", "unlock"]);
});

it("keeps one store open for a snapshot's first reads", async () => {
  await measure("B", "/bench", "lanes");
  expect(bench.firstReadHosts).toEqual([{ store: 1, startupCookie: 1, storeCookie: 1, lanes: ["navigation", "search"] }]);
  expect(bench.events).toEqual(["open 1", "first reads", "close 1", "release", "unlock"]);
});

it("closes the reopened store when a seeded first read fails", async () => {
  bench.state.failFirstReads = true;
  await expect(measure("A", "/bench", "model")).rejects.toThrow("first-read-failed");
  expect(bench.events).toEqual(["open 1", "rebuild", "close 1", "open 2", "first reads", "close 2", "release", "unlock"]);
});

it("releases the profile and lock when the store does not reopen", async () => {
  bench.state.refuseReopen = true;
  await expect(measure("A", "/bench", "model")).rejects.toThrow("reopen-refused");
  expect(bench.events).toEqual(["open 1", "rebuild", "close 1", "release", "unlock"]);
});
