import { expect, it, vi } from "vitest";
import { initializeDashboardReadModel } from "../../../../../src/backend/app/composition/dashboard/read-model.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { makeWorld, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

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

it.each([false, true])("proves three startup pages across unrelated commits and retries only for a run change (insert=%s)", async insert => {
  const world = await makeWorld();
  try {
    const { database, projection } = world;
    const runs = [6, 7, 8].map(seed => runRecordOf({ seed }));
    for (const run of runs) database.authority.runs.enqueue(run);
    const position = () => database.changes.capturedChangeKey().changeLogSeq;
    const start = position(), added = runRecordOf({ seed: 9 });
    const keys: string[] = [], sequences: number[] = [];
    const host = createReadModel(request => {
      if (request.kind !== "model-open") return;
      keys.push(request.key);
      if (keys.length > 6) throw new Error("unexpected startup restart");
      if (insert && keys.length === 2) database.authority.runs.enqueue(added);
      const at = world.clock.now().toISOString();
      database.withAuthorityTransaction(repositories => repositories.notificationHealth.put({
        concern: "disk-space", active: true, occurrence: keys.length, observedAt: at, createdAt: at, samples: [],
      }));
      const seq = position();
      sequences.push(seq);
      const offset = Number(request.key.slice("startup:".length));
      const page = { runs: offset === 0 && keys.length > 3 ? [added, runs[0]] : runs.slice(offset, offset + 1), next: offset === 2 ? null : offset + 1 };
      queueMicrotask(() => host.publish({ state: "live", seq, views: [{ key: request.key, body: JSON.stringify(page), pinned: true }],
        removed: [], acknowledged: request.request }));
    });
    host.publish({ state: "live", seq: start, views: [], removed: [], acknowledged: 0 });
    const rebuild = vi.spyOn(projection, "rebuildFromAuthority");
    await initializeDashboardReadModel(host.readModel, projection);
    const pages = ["startup:0", "startup:1", "startup:2"];
    expect(keys).toEqual(insert ? [...pages, ...pages] : pages);
    expect(new Set([start, ...sequences]).size).toBe(keys.length + 1);
    expect(rebuild).toHaveBeenNthCalledWith(1, { start, runs });
    const outcomes = rebuild.mock.results.map(result => {
      if (result.type !== "return") throw new Error(`unexpected rebuild result: ${result.type}`);
      return result.value;
    });
    expect(outcomes).toEqual(insert ? ["stale", "rebuilt"] : ["rebuilt"]);
    if (insert) expect(rebuild).toHaveBeenNthCalledWith(2, { start: sequences[2], runs: [added, ...runs] });
  } finally { await world.dispose(); }
});
