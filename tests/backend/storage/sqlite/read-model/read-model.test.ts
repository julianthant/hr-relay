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
    publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 0 });
    const settled = vi.fn();
    const wait = readModel.whenAt(4, AbortSignal.timeout(1_000)).then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    publish({ state: "live", seq: 4, views: [{ ...row, body: '{"version":2}' }], removed: [], acknowledged: 0 });
    await wait;
    expect(readModel.body(key)).toEqual({ generation: 1, seq: 4, body: '{"version":2}' });
  });

  it("invalidates the generation immediately and waits for a new body during rebuild", async () => {
    const { readModel, publish, request } = host();
    publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 0 });
    publish({ state: "rebuilding" });
    const opened = readModel.open(key, AbortSignal.timeout(1_000));
    expect(readModel.position()).toEqual({ generation: 2, seq: 3, state: "rebuilding" });
    expect(readModel.body(key)).toBeUndefined();
    expect(request).toHaveBeenCalledWith({ kind: "model-open", key, request: 1 });
    publish({ state: "live", seq: 5, views: [{ ...row, body: '{"version":3}' }], removed: [], acknowledged: 1 });
    await expect(opened).resolves.toBe('{"version":3}');
  });

  it("holds a reopened cached body until the lane acknowledges its pin across an eviction in flight", async () => {
    const { readModel, publish, request } = host(40);
    publish({ state: "live", seq: 3, views: [{ ...row, pinned: false }], removed: [], acknowledged: 0 });
    const settled = vi.fn();
    const opened = readModel.open(key, AbortSignal.timeout(1_000)).then(body => { settled(); return body; });
    expect(request).toHaveBeenLastCalledWith({ kind: "model-open", key, request: 1 });
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    publish({ state: "live", seq: 3, views: [], removed: [key], acknowledged: 0 });
    publish({ state: "live", seq: 4, views: [{ ...row, body: '{"version":2}' }], removed: [], acknowledged: 1 });
    await expect(opened).resolves.toBe('{"version":2}');
    const filler = (index: number) => ({ key: `run-detail:filler-${String(index)}` as const, body: '"filler-body"', pinned: false });
    publish({ state: "live", seq: 5, views: [filler(1), filler(2), filler(3)], removed: [], acknowledged: 1 });
    expect(readModel.body(filler(1).key)).toBeUndefined();
    expect(readModel.body(key)?.body).toBe('{"version":2}');
  });

  it("reports the issued IDs for both completed and pending opens when their pins are reissued", async () => {
    const { readModel, publish, reopen, request } = host();
    const first = new AbortController(), second = new AbortController();
    const issuedFirst = vi.fn(), issuedSecond = vi.fn(), settledSecond = vi.fn();
    publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 0 });
    const opened = readModel.open(key, first.signal, undefined, { onIssued: issuedFirst });
    const pending = readModel.open(key, second.signal, undefined, { onIssued: issuedSecond }).then(settledSecond);
    const drained = Promise.allSettled([opened, pending]);
    try {
      expect(issuedFirst.mock.calls).toEqual([[1]]);
      expect(issuedSecond.mock.calls).toEqual([[2]]);
      publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 1 });
      await expect(opened).resolves.toBe(row.body);
      expect(settledSecond).not.toHaveBeenCalled();
      publish({ state: "rebuilding" });
      reopen();
      expect(issuedFirst.mock.calls).toEqual([[1], [3]]);
      expect(issuedSecond.mock.calls).toEqual([[2], [4]]);
      expect(request).toHaveBeenCalledWith({ kind: "model-open", key, reopen: 1, request: 3 });
      expect(request).toHaveBeenCalledWith({ kind: "model-open", key, reopen: 2, request: 4 });
      publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 2 });
      await Promise.resolve();
      expect(settledSecond).not.toHaveBeenCalled();
      publish({ state: "live", seq: 3, views: [row], removed: [], acknowledged: 4 });
      await pending;
      expect(settledSecond).toHaveBeenCalledOnce();
      expect(settledSecond).toHaveBeenCalledWith(row.body);
    } finally {
      first.abort();
      second.abort();
      await drained;
    }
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

  it.each([[60, 40], [40, 60]].flatMap(sizes => [["a", "b"], ["b", "a"]].map(order => ({ sizes, order }))))(
    "replaces two pinned bodies with $sizes in the order $order when the final set fits", ({ sizes: [a = 0, b = 0], order }) => {
      const { readModel, publish } = host(100);
      const view = (id: string, size: number) => ({ key: `run-detail:${id}` as const, body: "x".repeat(size), pinned: true });
      publish({ state: "live", seq: 1, views: [view("a", 50), view("b", 50)], removed: [], acknowledged: 0 });
      publish({ state: "live", seq: 2, views: order.map(id => view(id, id === "a" ? a : b)), removed: [], acknowledged: 0 });
      expect(readModel.body("run-detail:a")).toMatchObject({ seq: 2, body: "x".repeat(a) });
      expect(readModel.body("run-detail:b")).toMatchObject({ seq: 2, body: "x".repeat(b) });
      expect(() => { publish({ state: "live", seq: 3, views: [view("b", 40), view("a", 61)], removed: [], acknowledged: 0 }); })
        .toThrow("dashboard-read-model-pinned-body-limit");
      expect(readModel.body("run-detail:a")).toMatchObject({ seq: 2, body: "x".repeat(a) });
    });

  it("accounts for UTF-8 bytes and evicts the least recent unpinned body", () => {
    const { readModel, publish } = host(12);
    const active = { key, body: '"é"', pinned: true } as const;
    const first = { key: "run-detail:first", body: '"é"', pinned: false } as const;
    const second = { key: "run-detail:second", body: '"é"', pinned: false } as const;
    const third = { key: "run-detail:third", body: '"é"', pinned: false } as const;
    publish({ state: "live", seq: 5, views: [active, first, second], removed: [], acknowledged: 0 });
    expect(readModel.body(first.key)).toBeDefined();
    publish({ state: "live", seq: 6, views: [third], removed: [], acknowledged: 0 });
    expect(readModel.body(active.key)).toBeDefined();
    expect(readModel.body(first.key)).toBeDefined();
    expect(readModel.body(second.key)).toBeUndefined();
    expect(readModel.body(third.key)).toBeDefined();
  });
});
