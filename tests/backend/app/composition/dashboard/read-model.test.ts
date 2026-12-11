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
