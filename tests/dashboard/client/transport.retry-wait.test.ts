import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { DashboardClientError } from "../../../src/dashboard/client/index.js";
import { createDashboardTransport } from "../../../src/dashboard/client/transport.js";

describe("run-start read retries", () => {
  it.each(["retryable 503", "network failure"] as const)("drops the wait after a %s as soon as the caller cancels", async trigger => {
    vi.useFakeTimers();
    const failures: unknown[] = [], signals: (AbortSignal | null | undefined)[] = [];
    const transport = createDashboardTransport({ baseUrl: "http://relay.test", onFailure: failure => { failures.push(failure); },
      fetchImpl: async (_url, init) => {
        signals.push(init?.signal);
        if (trigger === "network failure") throw new TypeError("Failed to fetch");
        return Response.json({ state: "error", code: "STORAGE_SNAPSHOT_CHANGED", message: "busy", retryable: true }, { status: 503 });
      } });
    try {
      const controller = new AbortController(), reason = new Error("synthetic wait cancellation");
      let failure: unknown;
      void transport.requestJson("/api/v1/workbooks", { signal: controller.signal }).catch((error: unknown) => { failure = error; });
      await vi.advanceTimersByTimeAsync(0);
      assert.equal(vi.getTimerCount(), 1);
      assert.equal(signals.length, 1);
      controller.abort(reason);
      assert.equal(vi.getTimerCount(), 0);
      assert.equal(signals[0]?.aborted, false);
      await vi.advanceTimersByTimeAsync(0);
      assert.ok(failure instanceof DashboardClientError);
      assert.equal(failure.kind, "network");
      assert.equal(failure.retryable, true);
      assert.equal(failure.cause, reason);
      await vi.advanceTimersByTimeAsync(250);
      assert.equal(signals.length, 1);
      assert.deepEqual(failures, []);
    } finally { vi.useRealTimers(); }
  });
});
