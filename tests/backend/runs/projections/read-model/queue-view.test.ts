import { expect, it, vi } from "vitest";
import { readQueueDay } from "../../../../../src/backend/runs/projections/read-model/queue-view.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";

const day = "2026-09-09";
const key = "queue-day:2026-09-09";
const workers = { revision: 1, facts: { workers: [], startupPending: [] } };

it("drops a cached Queue day during rebuild and waits for the live generation", async () => {
  const host = createReadModel(vi.fn());
  const publish = (body: string, seq: number) => host.publish({ state: "live", seq, acknowledged: seq,
    views: [{ key, body, pinned: false, processRevision: 1 }], removed: [] });
  publish("old", 1);
  host.publish({ state: "rebuilding" });
  const settled = vi.fn();
  const read = readQueueDay(host.readModel, day, {}, workers).then(settled);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  publish("new", 2);
  await read;
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ body: "new" }));
});

it("fails a rebuilding Queue day at the caller's deadline with the catalogued error", async () => {
  const host = createReadModel(vi.fn());
  const owner = new AbortController();
  const read = readQueueDay(host.readModel, day, { signal: owner.signal }, workers);
  owner.abort();
  await expect(read).rejects.toMatchObject({ code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
});

it("reuses a pushed day until worker facts change and rejects the old generation", async () => {
  const send = vi.fn();
  const host = createReadModel(send);
  const publish = (revision: number) => host.publish({ state: "live", seq: 7, acknowledged: revision,
    views: [{ key, body: String(revision), pinned: false, processRevision: revision }], removed: [] });
  publish(1);
  const first = await readQueueDay(host.readModel, day, {}, workers);
  expect(first.body).toBe("1");
  expect(send).toHaveBeenCalledExactlyOnceWith({ kind: "model-touch", key });
  const changed = readQueueDay(host.readModel, day, {}, { ...workers, revision: 2 });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "model-open", key, queue: {
    revision: 2, facts: JSON.stringify(workers.facts),
  } }));
  publish(2);
  const fresh = await changed;
  expect(fresh.body).toBe("2");
  expect(fresh.current()).toBe(true);
  host.publish({ state: "rebuilding" });
  expect(fresh.current()).toBe(false);
});

it.each([
  { boundary: "expiry", cached: 100, during: 101, fresh: 102, invalid: 102 },
  { boundary: "rollback", cached: 101, during: 102, fresh: 101, invalid: 100 },
])("rejects a card outside its lease window on a cache hit, open and stamp after $boundary", async ({ boundary, cached, during, fresh, invalid }) => {
  const send = vi.fn();
  const host = createReadModel(send);
  const publish = (body: string, acknowledged: number, time: number) => host.publish({ state: "live", seq: 1, acknowledged,
    views: [{ key, body, pinned: false, processRevision: 1, ...(boundary === "expiry" ? { validUntil: time } : { builtAt: time }) }], removed: [] });
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(100);
    publish("stale", 0, cached);
    const read = readQueueDay(host.readModel, day, {}, workers);
    vi.setSystemTime(101);
    publish("stale during render", 1, during);
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "model-open", request: 2 }));
    publish("fresh", 2, fresh);
    const result = await read;
    expect(result.body).toBe("fresh");
    expect(result.current()).toBe(true);
    vi.setSystemTime(invalid);
    expect(result.current()).toBe(false);
  } finally { vi.useRealTimers(); }
});
