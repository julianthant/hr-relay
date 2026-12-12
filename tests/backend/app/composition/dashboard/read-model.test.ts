import { expect, it, vi } from "vitest";
import { initializeDashboardReadModel } from "../../../../../src/backend/app/composition/dashboard/read-model.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

it("uses a model startup page to rebuild the existing projection", async () => {
  const run = runRecordOf({ seed: 5 });
  const host = createReadModel(request => {
    if (request.kind !== "model-open") return;
    queueMicrotask(() => host.publish({ state: "live", seq: 15, views: [
      { key: "startup:0", body: JSON.stringify({ runs: [run], next: null }), pinned: true },
    ], removed: [], acknowledged: request.request }));
  });
  host.publish({ state: "live", seq: 15, views: [], removed: [], acknowledged: 0 });
  const rebuildFromAuthority = vi.fn(() => "rebuilt" as const);
  await initializeDashboardReadModel(host.readModel, { rebuildFromAuthority });
  expect(rebuildFromAuthority).toHaveBeenCalledExactlyOnceWith({ start: 15, runs: [run] });
});

function pagedModel() {
  const runs = [runRecordOf({ seed: 6 }), runRecordOf({ seed: 7 }), runRecordOf({ seed: 8 })];
  const pages = new Map([["startup:0", { runs: runs.slice(0, 1), next: 25 }], ["startup:25", { runs: runs.slice(1, 2), next: 50 }],
    ["startup:50", { runs: runs.slice(2), next: null }]]);
  let opens = 0;
  const host = createReadModel(request => {
    if (request.kind !== "model-open") return;
    opens += 1;
    const seq = 14 + opens;
    queueMicrotask(() => host.publish({ state: "live", seq, views: [{ key: request.key, body: JSON.stringify(pages.get(request.key)), pinned: true }],
      removed: [], acknowledged: request.request }));
  });
  host.publish({ state: "live", seq: 15, views: [], removed: [], acknowledged: 0 });
  return { host, runs, pages, opens: () => opens };
}

it("keeps the startup baseline across unrelated commits between pages and lets the fold prove the interval", async () => {
  const { host, runs, opens } = pagedModel();
  const rebuildFromAuthority = vi.fn(() => "rebuilt" as const);
  await initializeDashboardReadModel(host.readModel, { rebuildFromAuthority });
  expect(opens()).toBe(3);
  expect(rebuildFromAuthority).toHaveBeenCalledExactlyOnceWith({ start: 15, runs });
});

it("restarts the startup baseline from the first page when the fold finds a changed run", async () => {
  const { host, runs, pages, opens } = pagedModel();
  const updated = runRecordOf({ seed: 6, version: 2 });
  const rebuildFromAuthority = vi.fn<(baseline: { readonly start: number }) => "rebuilt" | "stale">()
    .mockImplementationOnce(() => { pages.set("startup:0", { runs: [updated], next: 25 }); return "stale"; })
    .mockReturnValueOnce("rebuilt");
  await initializeDashboardReadModel(host.readModel, { rebuildFromAuthority });
  expect(opens()).toBe(6);
  expect(rebuildFromAuthority).toHaveBeenNthCalledWith(1, { start: 15, runs });
  expect(rebuildFromAuthority).toHaveBeenNthCalledWith(2, { start: 17, runs: [updated, ...runs.slice(1)] });
});
