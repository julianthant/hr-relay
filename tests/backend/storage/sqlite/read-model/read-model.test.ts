import { describe, expect, it, vi } from "vitest";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";

const key = "run-detail:run-example";
const row = { key, body: '{"version":1}', pinned: true } as const;

function host(maxBodyBytes?: number) {
  const request = vi.fn();
  return { request, ...createReadModel(request, maxBodyBytes) };
}

describe("ReadModel", () => {
  it("releases a commit waiter only after the body at its sequence is available", async () => {
    const { readModel, publish } = host();
    publish({ state: "live", seq: 3, views: [row], removed: [] });
    const settled = vi.fn();
    const wait = readModel.whenAt(4, AbortSignal.timeout(1_000)).then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    publish({ state: "live", seq: 4, views: [{ ...row, body: '{"version":2}' }], removed: [] });
    await wait;
    expect(readModel.body(key)).toEqual({ generation: 1, seq: 4, body: '{"version":2}' });
  });

  it("invalidates the generation immediately and waits for a new body during rebuild", async () => {
    const { readModel, publish, request } = host();
    publish({ state: "live", seq: 3, views: [row], removed: [] });
    publish({ state: "rebuilding" });
    const opened = readModel.open(key, AbortSignal.timeout(1_000));
    expect(readModel.position()).toEqual({ generation: 2, seq: 3, state: "rebuilding" });
    expect(readModel.body(key)).toBeUndefined();
    expect(request).toHaveBeenCalledWith({ kind: "model-open", key });
    publish({ state: "live", seq: 5, views: [{ ...row, body: '{"version":3}' }], removed: [] });
    await expect(opened).resolves.toBe('{"version":3}');
  });

  it.each(["deadline", "degraded"])("fails an open by name on %s", async reason => {
    const { readModel, publish } = host();
    const deadline = new AbortController();
    const opened = readModel.open(key, deadline.signal);
    if (reason === "deadline") deadline.abort(new DOMException("Timed out", "TimeoutError"));
    else publish({ state: "degraded" });
    await expect(opened).rejects.toMatchObject({ name: "DashboardReadModelError", code: "DASHBOARD_READ_MODEL_UNAVAILABLE" });
    expect(readModel.body(key)).toBeUndefined();
  });

  it("accounts for UTF-8 bytes and evicts the least recent unpinned body", () => {
    const { readModel, publish } = host(12);
    const active = { key, body: '"é"', pinned: true } as const;
    const first = { key: "run-detail:first", body: '"é"', pinned: false } as const;
    const second = { key: "run-detail:second", body: '"é"', pinned: false } as const;
    const third = { key: "run-detail:third", body: '"é"', pinned: false } as const;
    publish({ state: "live", seq: 5, views: [active, first, second], removed: [] });
    expect(readModel.body(first.key)).toBeDefined();
    publish({ state: "live", seq: 6, views: [third], removed: [] });
    expect(readModel.body(active.key)).toBeDefined();
    expect(readModel.body(first.key)).toBeDefined();
    expect(readModel.body(second.key)).toBeUndefined();
    expect(readModel.body(third.key)).toBeDefined();
  });
});
