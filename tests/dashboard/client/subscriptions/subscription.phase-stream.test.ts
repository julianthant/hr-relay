import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import * as dayState from "../../../../src/dashboard/client/queries/day-state.js";
import {
  assertStopped,
  dayOf,
  hello,
  liveAtCursorTwo,
  OTHER_RUN,
  removePatch,
  replacePatch,
  snapshotEnvelope,
  subscribe,
  surfaceOf,
  tick,
} from "../../../support/helpers/dashboard/day-subscription-harness.js";

describe("dashboard day subscription phase", () => {
  it("stops a snapshot whose day differs from the subscription", () => {
    const harness = subscribe();
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push({
      type: "snapshot",
      rows: [],
      topic: "dashboard-day",
      position: 0,
      cursor: "pc:1",
      payload: { ...dayOf([surfaceOf(1)], "pc:1"), day: "2026-08-02" },
    });
    assertStopped(harness, /day-request-identity-mismatch/);
    assert.equal(harness.days.length, 0);
    harness.close();
  });

  it("stops a snapshot whose descriptor or generation differs from the greeting", () => {
    for (const field of ["descriptorHash", "projectionGeneration"] as const) {
      const harness = subscribe();
      harness.streams[0].push(hello("pc:1"));
      const payload = {
        ...dayOf([], "pc:1"),
        [field]: field === "descriptorHash" ? "e".repeat(64) : 8,
      };
      harness.streams[0].push({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: "pc:1", payload });
      assertStopped(harness, /day-stream-authority-mismatch/);
      assert.equal(harness.days.length, 0);
      harness.close();
    }
  });

  it("stops a snapshot whose cursor differs from its snapshot cursor", () => {
    const harness = subscribe();
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push({
      type: "snapshot",
      rows: [],
      topic: "dashboard-day",
      position: 0,
      cursor: "pc:1",
      payload: dayOf([], "pc:2"),
    });
    assertStopped(harness, /day-stream-cursor-mismatch/);
    assert.equal(harness.days.length, 0);
    harness.close();
  });

  it("ignores a snapshot older than the held cursor", () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(9)]));
    assert.equal(harness.days.length, 2);
    assert.equal(harness.days[1].queueSurfaces[0].rowRevision, 2);
    assert.equal(harness.states.at(-1)?.state, "connecting");
    harness.close();
  });

  it("publishes a snapshot at the held cursor and a first snapshot", () => {
    const harness = subscribe();
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
    assert.equal(harness.days.length, 1);
    harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(4)]));
    assert.equal(harness.days.length, 2);
    assert.equal(harness.days[1].queueSurfaces[0].rowRevision, 4);
    assert.equal(harness.streams.length, 1);
    harness.close();
  });

  it("ignores a patch at or below the held cursor", () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push(replacePatch("pc:2", 9));
    harness.streams[0].push(replacePatch("pc:1", 1));
    assert.equal(harness.days.length, 2);
    assert.equal(harness.days[1].queueSurfaces[0].rowRevision, 2);
    assert.equal(harness.streams.length, 1);
    harness.close();
  });

  it("reconnects without resume when a patch has no held baseline or skips a cursor", () => {
    const gap = liveAtCursorTwo();
    gap.streams[0].push(replacePatch("pc:4", 4));
    assert.equal(gap.days.length, 2);
    assert.deepEqual(gap.scheduled, [0]);
    gap.runScheduled();
    assert.equal(gap.streams[1].lastEventId, undefined);
    gap.close();

    const noHeld = subscribe();
    noHeld.streams[0].push(hello("pc:1"));
    noHeld.streams[0].push(replacePatch("pc:1", 1));
    assert.equal(noHeld.days.length, 0);
    assert.deepEqual(noHeld.states.at(-1), { state: "connecting" });
    assert.deepEqual(noHeld.scheduled, [0]);
    noHeld.runScheduled();
    assert.equal(noHeld.streams[1].lastEventId, undefined);
    noHeld.close();
  });

  it("reconnects without resume when a patch fails to apply", () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push(removePatch("pc:3", OTHER_RUN));
    assert.equal(harness.days.length, 2);
    assert.deepEqual(harness.states.at(-1), { state: "connecting" });
    assert.deepEqual(harness.scheduled, [0]);
    harness.runScheduled();
    assert.equal(harness.streams[1].lastEventId, undefined);
    harness.close();
  });

  it("stops when applying a patch throws something other than a protocol error", () => {
    const harness = liveAtCursorTwo();
    const published = harness.days.length;
    const fault = new Error("patch applicator failed");
    const apply = vi.spyOn(dayState, "applyDashboardDayPatch").mockImplementation(() => {
      throw fault;
    });
    try {
      harness.streams[0].push(replacePatch("pc:3", 3));
    } finally {
      apply.mockRestore();
    }
    const state = harness.states.at(-1);
    assert.equal(state?.state, "stopped");
    if (state?.state === "stopped") {
      assert.equal(state.error?.kind, "protocol");
      assert.equal(state.error?.message, fault.message);
    }
    assert.equal(harness.days.length, published);
    assert.deepEqual(harness.scheduled, []);
    assert.equal(harness.streams.length, 1);
    harness.close();
  });

  it("publishes the next patch and advances the held cursor", () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push(replacePatch("pc:3", 3));
    assert.equal(harness.days.length, 3);
    assert.equal(harness.days[2].queueSurfaces[0].rowRevision, 3);
    assert.equal(harness.streams.length, 1);
    assert.deepEqual(harness.scheduled, []);
    harness.close();
  });

  it("reconnects with the held cursor when the stream ends or the transport reports a network failure", async () => {
    for (const end of ["eof", "network"] as const) {
      const harness = liveAtCursorTwo();
      if (end === "eof") harness.streams[0].eof();
      else {
        harness.streams[0].fail(new DashboardClientError({
          kind: "network",
          message: "stream /events/v1: fetch failed",
          retryable: true,
        }));
      }
      await tick();
      assert.deepEqual(harness.states.at(-1), { state: "reconnecting" });
      assert.deepEqual(harness.scheduled, [1000]);
      harness.runScheduled();
      assert.equal(harness.streams[1].lastEventId, "pc:2");
      assert.equal(harness.streams[1].lastProjectionGeneration, 7);
      harness.close();
    }
  });

  it("stops on a non-network rejection and classifies an unknown rejection", async () => {
    const http = new DashboardClientError({
      kind: "http",
      status: 500,
      code: "PROJECTION_DEGRADED",
      message: "the day projection is unavailable",
      retryable: true,
    });
    const refused = liveAtCursorTwo();
    refused.streams[0].fail(http);
    await tick();
    const stopped = refused.states.at(-1);
    assert.equal(stopped?.state, "stopped");
    if (stopped?.state === "stopped") assert.equal(stopped.error, http);
    assert.deepEqual(refused.scheduled, []);
    refused.close();

    const cause = new Error("ReadableStream errored");
    const unknown = liveAtCursorTwo();
    unknown.streams[0].fail(cause);
    await tick();
    const last = unknown.states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state === "stopped") {
      assert.equal(last.error?.kind, "protocol");
      assert.match(last.error?.message ?? "", /unclassified stream rejection/);
      assert.equal(last.error?.cause, cause);
    }
    assert.deepEqual(unknown.scheduled, []);
    unknown.close();
  });

  it("stops on close from a waiting, open, or greeted stream and cancels a pending reconnect", async () => {
    const waiting = liveAtCursorTwo();
    waiting.streams[0].push(replacePatch("pc:4", 4));
    assert.deepEqual(waiting.scheduled, [0]);
    waiting.close();
    assert.deepEqual(waiting.states.at(-1), { state: "stopped" });
    assert.throws(() => waiting.runScheduled(), /no reconnect was scheduled/);

    const open = subscribe();
    open.close();
    assert.deepEqual(open.states.at(-1), { state: "stopped" });

    const greeted = liveAtCursorTwo();
    greeted.close();
    await tick();
    assert.deepEqual(greeted.states.at(-1), { state: "stopped" });
    assert.deepEqual(greeted.scheduled, []);
  });

  it("ignores later envelopes and stream endings once stopped", async () => {
    const harness = liveAtCursorTwo();
    harness.close();
    const days = harness.days.length;
    harness.streams[0].push(hello("pc:9", 8));
    harness.streams[0].push(snapshotEnvelope("pc:9", [surfaceOf(9)], 8));
    harness.streams[0].eof();
    await tick();
    assert.equal(harness.days.length, days);
    assert.deepEqual(harness.states.at(-1), { state: "stopped" });
    assert.deepEqual(harness.scheduled, []);
    assert.equal(harness.streams.length, 1);
  });
});
