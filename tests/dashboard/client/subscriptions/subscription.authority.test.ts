import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { NotificationPublicationWireSchema, type NotificationArrival } from "../../../../src/models/dashboard/subscription.js";
import { DAY, HASH_D, dayOf, hello, liveAtCursorTwo, snapshotEnvelope, subscribe, surfaceOf, tick, type Harness } from "./subscription.harness.js";

it("rejects a wrong-day snapshot and ignores callbacks from superseded handles", async () => {
  const h = liveAtCursorTwo();
  const prior = h.days.length;
  h.streams[0].eof(); await tick(); h.runScheduled();
  h.streams[0].push(snapshotEnvelope("pc:9", [surfaceOf(99)]));
  assert.equal(h.days.length, prior);
  h.streams[1].push(hello("pc:2"));
  h.streams[1].push(snapshotEnvelope("pc:3", [surfaceOf(3)]));
  assert.equal(h.days.length, prior + 1);
  h.streams[1].push({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: "pc:4",
    payload: { ...dayOf([surfaceOf(4)], "pc:4"), day: "2026-08-02" } });
  assert.equal(h.days.length, prior + 1);
  const state = h.states.at(-1); assert.equal(state?.state, "stopped");
  if (state?.state !== "stopped") assert.fail("expected refusal");
  assert.match(state.error?.message ?? "", /day-request-identity-mismatch/u);
  h.close(); h.streams[1].push(snapshotEnvelope("pc:5", [surfaceOf(5)]));
  assert.equal(h.days.length, prior + 1);
});

describe("dashboard day subscription authority", () => {
  for (const field of ["day", "descriptorHash", "projectionGeneration", "snapshotCursor"] as const) {
    it(`stops a snapshot with mismatched ${field}`, () => {
      const h = subscribe();
      h.streams[0].push(hello("pc:1"));
      const payload = { ...dayOf([], "pc:1"), [field]: field === "day" ? "2026-08-04" : field === "descriptorHash" ? "e".repeat(64) : field === "projectionGeneration" ? 8 : "pc:2" };
      h.streams[0].push({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: "pc:1", payload });
      assert.equal(h.days.length, 0);
      assert.equal(h.states.at(-1)?.state, "stopped");
      h.close();
    });
  }
  it("requires the replacement stream's hello before publishing a reconnect snapshot", async () => {
    const h = liveAtCursorTwo();
    h.streams[0].eof();
    await tick();
    h.runScheduled();
    h.streams[1].push(snapshotEnvelope("pc:2", [surfaceOf(2)]));
    assert.equal(h.days.length, 2);
    assert.equal(h.states.at(-1)?.state, "stopped");
    h.close();
  });
});

it("rejects a lower-cursor snapshot with stale authority instead of silently discarding it", () => {
  for (const field of ["day", "descriptorHash", "projectionGeneration"] as const) {
    const h = liveAtCursorTwo();
    const payload = { ...dayOf([], "pc:1"), [field]: field === "day" ? "2026-08-04" : field === "descriptorHash" ? "e".repeat(64) : 8 };
    h.streams[0].push({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: "pc:1", payload });
    assert.equal(h.days.length, 2);
    const state = h.states.at(-1);
    assert.equal(state?.state, "stopped");
    assert.ok(state?.state === "stopped" && state.error?.kind === "protocol");
    h.close();
  }
});

it("resets a high cursor on same-generation descriptor replacement and publishes the lower matching snapshot", async () => {
  const h = liveAtCursorTwo();
  const descriptorHash = "e".repeat(64);
  h.streams[0].eof();
  await tick();
  h.runScheduled();
  assert.equal(h.streams[1].lastEventId, "pc:2");
  assert.equal(h.streams[1].lastProjectionGeneration, 7);
  h.streams[1].push({ ...hello("pc:1"), descriptorHash });
  h.streams[1].push({ type: "snapshot", topic: "dashboard-day", rows: [], position: 0, cursor: "pc:1", payload: { ...dayOf([surfaceOf(5)], "pc:1"), descriptorHash } });
  assert.equal(h.days.length, 3);
  assert.equal(h.days[2].descriptorHash, descriptorHash);
  assert.equal(h.days[2].queueSurfaces[0].rowRevision, 5);
  h.streams[1].eof();
  await tick();
  h.runScheduled();
  assert.equal(h.streams[2].lastEventId, "pc:1");
  assert.equal(h.streams[2].lastProjectionGeneration, 7);
  h.close();
});

const PUBLISHED_ROW = {
  kind: "notification", notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1,
  publicationId: "b".repeat(64), trigger: "storage", readState: "unread", state: "unread", severity: "warning", title: "Storage health degraded",
  occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "not-applicable" }, sourceEvent: { state: "available", kind: "storage-degraded" },
};
function publicationEnvelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "notification-publication", cursor: "pc:2", day: DAY, descriptorHash: HASH_D, projectionGeneration: 7, listed: PUBLISHED_ROW, target: { kind: "storage" },
    publication: { sourceId: "a".repeat(64), actorId: "local-operator", durable: "created", notification: PUBLISHED_ROW }, ...overrides };
}
function startPublications(onPublication: (arrival: NotificationArrival) => void): Harness {
  const h = subscribe(onPublication);
  h.streams[0].push(hello("pc:1"));
  h.streams[0].push(snapshotEnvelope("pc:1", []));
  h.streams[0].push({ type: "health", state: "live" });
  return h;
}
describe("committed publication transport", () => {
  it("delivers explicit publications once without deriving them from baseline or resnapshots", () => {
    const publications: NotificationArrival[] = [], h = startPublications(value => publications.push(value));
    assert.equal(publications.length, 0);
    h.streams[0].push(publicationEnvelope()); h.streams[0].push(publicationEnvelope());
    assert.equal(publications.length, 1);
    h.streams[0].push(snapshotEnvelope("pc:1", []));
    assert.equal(publications.length, 1);
    h.close();
  });
  it("ignores superseded and closed stream callbacks and does not toast reconnect snapshots", async () => {
    const publications: NotificationArrival[] = [], h = startPublications(value => publications.push(value));
    h.streams[0].eof(); await tick(); h.runScheduled();
    h.streams[0].push(publicationEnvelope());
    assert.equal(publications.length, 0);
    h.streams[1].push(hello("pc:1")); h.streams[1].push(snapshotEnvelope("pc:1", [])); h.streams[1].push({ type: "health", state: "live" });
    assert.equal(publications.length, 0);
    h.streams[1].push(publicationEnvelope());
    assert.equal(publications.length, 1);
    h.streams[0].eof(); await tick(); assert.equal(h.streams.length, 2);
    h.close(); h.streams[1].push(publicationEnvelope()); assert.equal(publications.length, 1);
  });
  it("refuses wrong day, descriptor, generation and actor, and requires the handshake baseline", () => {
    const publication = NotificationPublicationWireSchema.parse(publicationEnvelope().publication);
    for (const overrides of [{ day: "2026-08-02" }, { descriptorHash: "c".repeat(64) }, { projectionGeneration: 8 },
      { publication: { ...publication, actorId: "other-operator" } },
      { publication: { ...publication, actorId: "other-operator", notification: { ...publication.notification, actorId: "other-operator" } }, listed: { ...publication.notification, actorId: "other-operator" } }]) {
      const publications: NotificationArrival[] = [], h = startPublications(value => publications.push(value));
      h.streams[0].push(publicationEnvelope(overrides));
      assert.equal(publications.length, 0);
      assert.equal(h.states.at(-1)?.state, "stopped"); h.close();
    }
    const h = subscribe(() => { throw new Error("baseline publication was delivered"); });
    h.streams[0].push(hello("pc:1")); h.streams[0].push(publicationEnvelope());
    assert.equal(h.states.at(-1)?.state, "stopped"); h.close();
  });
});
