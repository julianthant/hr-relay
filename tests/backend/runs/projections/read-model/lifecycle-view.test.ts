import { expect, it } from "vitest";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { readLifecycleView } from "../../../../../src/backend/runs/projections/read-model/lifecycle-view.js";

it("waits through a rebuild and ignores the previous generation at the same sequence", async () => {
  const host = createReadModel(() => {});
  const publish = (busy: boolean) => host.publish({ state: "live", seq: 5, acknowledged: 0, removed: [],
    views: [{ key: "lifecycle", pinned: false, body: JSON.stringify({ runtimeGeneration: 1, admission: "open",
      pause: "running", busy, quitHeld: false, quitReady: true, runs: [] }) }] });
  publish(false);
  host.publish({ state: "rebuilding" });
  const reading = readLifecycleView(host.readModel, 5, AbortSignal.timeout(5_000));
  await Promise.resolve();
  publish(true);
  await expect(reading).resolves.toMatchObject({ seq: 5, facts: { busy: true } });
});

it("fails with the catalogued model error if the deadline expires during rebuilding", async () => {
  const host = createReadModel(() => {});
  const deadline = new AbortController();
  const reading = readLifecycleView(host.readModel, 8, deadline.signal);
  deadline.abort();
  await expect(reading).rejects.toMatchObject({ name: "DashboardReadModelError", code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});
