import assert from "node:assert/strict";
import { describe,it } from "vitest";
import type { DashboardStreamConnection } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { dashboardEventStreamBody } from "../../../../../src/backend/transports/http/subscriptions/sse-response.js";

describe("SSE lifecycle settlement", () => {
  it("closes an admitted connection when its started diagnostic fails, preserving that error", () => {
    let closed = 0;
    const failure = new Error("database-writer-unavailable");
    const connection: DashboardStreamConnection = { initial: [], pending: 0,
      next: async () => undefined, close: () => { closed++; throw new Error("cleanup-failed"); } };
    assert.throws(() => dashboardEventStreamBody(connection, () => { throw failure; }), error => error === failure);
    assert.equal(closed, 1);
  });
  it("releases the connection if initial serialization fails", () => {
    let closed = 0;
    const failure = new Error("initial-encode-failed");
    const envelope = { toJSON() { throw failure; } } as unknown as DashboardStreamConnection["initial"][number];
    const connection: DashboardStreamConnection = { initial: [envelope], pending: 0,
      next: async () => undefined, close: () => { closed++; } };
    assert.throws(() => dashboardEventStreamBody(connection), error => error === failure);
    assert.equal(closed, 1);
  });
  it("fails and releases a live subscription once when serialization throws, even after cancellation", async () => {
    const failure = new Error("live-encode-failed");
    const envelope = { type: "health", state: "live", toJSON() { throw failure; } } as const;
    const events: string[] = [];
    let closed = 0;
    const connection: DashboardStreamConnection = {
      initial: [],
      pending: 0,
      next: async () => envelope,
      close: () => { closed++; },
    };
    const reader = dashboardEventStreamBody(connection, phase => events.push(phase)).getReader();
    await assert.rejects(reader.read(), error => error === failure);
    await assert.rejects(reader.cancel(), error => error === failure);
    assert.equal(closed, 1);
    assert.deepEqual(events, ["started", "failed"]);
  });
  it("records connect and one actual close across cancellation races", async () => {
    const events: string[] = [];
    let closed = 0;
    const connection: DashboardStreamConnection = { initial: [], pending: 0,
      next: async () => undefined, close: () => { closed++; } };
    const reader = dashboardEventStreamBody(connection, phase => events.push(phase)).getReader();
    await reader.read(); await reader.cancel();
    assert.deepEqual(events, ["started", "settled"]); assert.equal(closed, 1);
  });
  it("records actual stream failure once and preserves the original error", async () => {
    const events: string[] = [];
    const connection: DashboardStreamConnection = { initial: [], pending: 0,
      next: async () => { throw new Error("stream-error"); }, close: () => {} };
    const reader = dashboardEventStreamBody(connection, phase => events.push(phase)).getReader();
    await assert.rejects(reader.read(), /stream-error/u);
    assert.deepEqual(events, ["started", "failed"]);
  });
});
