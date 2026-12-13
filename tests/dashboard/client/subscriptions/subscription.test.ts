import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DashboardClientError } from "../../../../src/dashboard/client/errors.js";
import { hello, liveAtCursorTwo, removePatch, replacePatch, snapshotEnvelope, subscribe, surfaceOf, tick } from "./subscription.harness.js";

describe("dashboard day subscription — cursor idempotence", () => {
  it("ignores a patch it has already applied instead of applying it twice", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(replacePatch("pc:2", 2));
    assert.equal(h.days.length, 2);
    assert.equal(h.streams.length, 1);
    h.close();
  });

  it("ignores a duplicate REMOVAL patch rather than resnapshotting on the run it already removed", () => {
    const h = subscribe();
    h.streams[0].push(hello("pc:1"));
    h.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
    h.streams[0].push(removePatch("pc:2", 2));
    assert.equal(h.days.length, 2);
    assert.equal(h.days[1].queueSurfaces.length, 0);

    h.streams[0].push(removePatch("pc:2", 2));
    assert.equal(h.days.length, 2);
    assert.equal(h.streams.length, 1);
    assert.equal(h.scheduled.length, 0);
    h.close();
  });

  it("serves each day with the cursor it was served at: the snapshot's, then each applied change's", () => {
    const h = liveAtCursorTwo();
    assert.equal(h.days[1].snapshotCursor, "pc:1", "a patched day keeps its snapshot cursor");
    assert.deepEqual(h.cursors, ["pc:1", "pc:2"]);
    h.close();
  });

  it("ignores an OLDER patch", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(replacePatch("pc:1", 1));
    assert.equal(h.days.length, 2);
    assert.equal(h.days[1].queueSurfaces[0].rowRevision, 2);
    assert.equal(h.streams.length, 1);
    h.close();
  });

  it("applies a change that skips cursors this connection was never sent", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push({ ...replacePatch("pc:7", 3), after: "pc:2" });
    assert.equal(h.days.length, 3);
    assert.equal(h.days[2].queueSurfaces[0].rowRevision, 3);
    assert.equal(h.streams.length, 1);
    assert.deepEqual(h.scheduled, []);
    h.close();
  });

  it("moves the held cursor on a change with no day part and delivers no day", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push({ type: "change", topic: "dashboard-day", rows: [], cursor: "pc:5", after: "pc:2", position: 0 });
    assert.equal(h.days.length, 2);
    h.streams[0].push(replacePatch("pc:6", 3));
    assert.equal(h.days.length, 3, "the next change follows the cursor the empty change set");
    h.streams[0].push({ ...replacePatch("pc:4", 4), after: "pc:2" });
    assert.equal(h.days.length, 3, "a change below the moved cursor is already applied");
    assert.deepEqual(h.scheduled, []);
    h.close();
  });

  it("applies a snapshot at the HELD cursor", () => {

    const h = liveAtCursorTwo();
    h.streams[0].push(snapshotEnvelope("pc:2", [surfaceOf(9)]));
    assert.equal(h.days.length, 3);
    assert.equal(h.days[2].queueSurfaces[0].rowRevision, 9);
    assert.equal(h.streams.length, 1);
    assert.equal(h.scheduled.length, 0);
    h.close();
  });

  it("ignores an OLDER snapshot", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(9)]));
    assert.equal(h.days.length, 2);
    assert.equal(h.days[1].queueSurfaces[0].rowRevision, 2);
    h.close();
  });

  it("applies the next cursor", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(replacePatch("pc:3", 3));
    assert.equal(h.days.length, 3);
    assert.equal(h.days[2].queueSurfaces[0].rowRevision, 3);
    h.close();
  });

  it("still resnapshots on a FORWARD gap", () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(replacePatch("pc:4", 4));
    assert.equal(h.days.length, 2);
    assert.deepEqual(h.scheduled, [0]);
    h.runScheduled();
    assert.equal(h.streams.length, 2);
    assert.equal(h.streams[1].lastEventId, undefined);
    h.close();
  });

  it("schedules exactly ONE reconnect for a gap: a superseded stream's ending is inert", async () => {
    const h = liveAtCursorTwo();
    h.streams[0].push(replacePatch("pc:4", 4));
    assert.deepEqual(h.scheduled, [0]);

    await tick();
    assert.deepEqual(h.scheduled, [0]);
    assert.deepEqual(h.states.map(({ state }) => state), ["connecting", "connecting"]);

    h.runScheduled();
    assert.equal(h.streams.length, 2);
    assert.equal(h.streams[1].lastEventId, undefined);
    h.close();
  });

  it("applies a REPLACEMENT generation's first snapshot even at a lower cursor", () => {
    const h = liveAtCursorTwo();

    h.streams[0].push(hello("pc:1", 8));
    h.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(5)], 8));
    assert.equal(h.days.length, 3);
    assert.equal(h.days[2].queueSurfaces[0].rowRevision, 5);
    h.close();
  });
});

describe("dashboard day subscription — stream failure classification", () => {
  it("reconnects with Last-Event-ID when the server ends the stream (EOF)", async () => {
    const h = liveAtCursorTwo();
    h.streams[0].eof();
    await tick();
    assert.deepEqual(h.states.at(-1), { state: "reconnecting" });
    assert.deepEqual(h.scheduled, [1000]);
    h.runScheduled();
    assert.equal(h.streams.length, 2);
    assert.equal(h.streams[1].lastEventId, "pc:2");
    h.close();
  });

  it("resumes and absorbs the REPLAYED envelope for free — the whole point of the cursor guard", async () => {

    const h = subscribe();
    h.streams[0].push(hello("pc:1"));
    h.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
    h.streams[0].push(removePatch("pc:2", 2));
    assert.equal(h.days.length, 2);
    assert.equal(h.days[1].queueSurfaces.length, 0);

    h.streams[0].eof();
    await tick();
    assert.deepEqual(h.scheduled, [1000]);
    h.runScheduled();
    assert.equal(h.streams.length, 2);
    assert.equal(h.streams[1].lastEventId, "pc:2");
    assert.equal(h.streams[1].lastProjectionGeneration, 7);

    h.streams[1].push(hello("pc:2"));
    h.streams[1].push(removePatch("pc:2", 2));
    assert.equal(h.days.length, 2);
    assert.equal(h.streams.length, 2);
    assert.deepEqual(h.scheduled, [1000]);
    assert.deepEqual(h.states.at(-1), { state: "reconnecting" });

    h.streams[1].push(snapshotEnvelope("pc:3", [surfaceOf(3)]));
    assert.equal(h.days.length, 3);
    assert.equal(h.days[2].queueSurfaces[0].rowRevision, 3);
    h.close();
  });

  it("reconnects when the stream fails with the transport's NETWORK error", async () => {
    const h = liveAtCursorTwo();
    h.streams[0].fail(new DashboardClientError({
      kind: "network",
      message: "stream /events/v1: fetch failed",
      retryable: true,
    }));
    await tick();
    assert.deepEqual(h.states.at(-1), { state: "reconnecting" });
    assert.deepEqual(h.scheduled, [1000]);
    h.runScheduled();
    assert.equal(h.streams.length, 2);
    assert.equal(h.streams[1].lastEventId, "pc:2");
    h.close();
  });

  it("reconnects on its own when the server cannot answer the stream right now", async () => {
    const h = liveAtCursorTwo();
    for (const attempt of [0, 1]) {
      h.streams[attempt].fail(new DashboardClientError({ kind: "http", status: 503, code: "STORAGE_SNAPSHOT_CHANGED", message: "changed", retryable: true }));
      await tick();
      assert.deepEqual(h.states.at(-1), { state: "reconnecting" });
      assert.deepEqual(h.scheduled, Array.from({ length: attempt + 1 }, () => 1000));
      h.runScheduled();
      assert.equal(h.streams[attempt + 1].lastEventId, "pc:2");
    }
    assert.equal(h.states.some(state => state.state === "stopped"), false);
    h.close();
  });

  it.each([
    { status: 500, code: "PROJECTION_DEGRADED", retryable: true },
    { status: 503, code: "ASSISTANT_UNAVAILABLE", retryable: false },
  ])("STOPS on an HTTP stream failure a reconnect cannot answer: $status $code", async failure => {
    const h = liveAtCursorTwo();
    const error = new DashboardClientError({ kind: "http", message: "the day projection is unavailable", ...failure });
    h.streams[0].fail(error);
    await tick();
    const last = h.states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state !== "stopped") assert.fail("expected stopped");
    assert.equal(last.error, error);
    assert.deepEqual(h.scheduled, []);
    assert.equal(h.streams.length, 1);
  });

  it("STOPS on a PROTOCOL stream failure", async () => {
    const h = liveAtCursorTwo();
    const error = new DashboardClientError({ kind: "protocol", message: "the stream answered a foreign topic" });
    h.streams[0].fail(error);
    await tick();
    const last = h.states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state !== "stopped") assert.fail("expected stopped");
    assert.equal(last.error, error);
    assert.deepEqual(h.scheduled, []);
  });

  it("STOPS on a SCHEMA stream failure", async () => {
    const h = liveAtCursorTwo();
    const error = new DashboardClientError({ kind: "schema", message: "stream body failed its wire schema" });
    h.streams[0].fail(error);
    await tick();
    const last = h.states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state !== "stopped") assert.fail("expected stopped");
    assert.equal(last.error, error);
    assert.deepEqual(h.scheduled, []);
  });

  it("STOPS on an UNCLASSIFIED rejection, naming it rather than retrying it", async () => {
    const h = liveAtCursorTwo();
    const cause = new Error("ReadableStream errored");
    h.streams[0].fail(cause);
    await tick();
    const last = h.states.at(-1);
    assert.equal(last?.state, "stopped");
    if (last?.state !== "stopped") assert.fail("expected stopped");
    assert.equal(last.error?.kind, "protocol");
    assert.match(last.error?.message ?? "", /unclassified stream rejection/);
    assert.match(last.error?.message ?? "", /ReadableStream errored/);
    assert.equal(last.error?.cause, cause);
    assert.deepEqual(h.scheduled, []);
    assert.equal(h.streams.length, 1);
  });
});
