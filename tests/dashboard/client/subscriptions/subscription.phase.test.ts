import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  assertStopped,
  dayOf,
  hello,
  liveAtCursorTwo,
  publicationEnvelope,
  PUBLISHED_ROW,
  replacePatch,
  snapshotEnvelope,
  subscribe,
  surfaceOf,
  tick,
} from "../../../support/helpers/dashboard/day-subscription-harness.js";

describe("dashboard day subscription phase", () => {
  it("starts waiting to connect and opens the first stream without a timer", () => {
    const harness = subscribe();
    assert.deepEqual(harness.states, [{ state: "connecting" }]);
    assert.equal(harness.streams.length, 1);
    assert.deepEqual(harness.scheduled, []);
    harness.close();
  });

  it("opens a new stream when the waiting timer fires, and ignores the superseded stream's ending", async () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push(replacePatch("pc:4", 4));
    assert.deepEqual(harness.states.at(-1), { state: "connecting" });
    assert.deepEqual(harness.scheduled, [0]);
    assert.equal(harness.streams.length, 1);
    await tick();
    assert.deepEqual(harness.scheduled, [0]);
    harness.runScheduled();
    assert.equal(harness.streams.length, 2);
    assert.equal(harness.streams[1].lastEventId, undefined);
    assert.equal(harness.streams[1].lastProjectionGeneration, undefined);
    harness.close();
  });

  it("stops on an unparsable envelope before and after hello", () => {
    const open = subscribe();
    open.streams[0].deliver("{");
    assertStopped(open, /malformed stream envelope/);
    open.close();

    const invalid = subscribe();
    invalid.streams[0].push({ type: "nope" });
    assertStopped(invalid, /malformed stream envelope/);
    invalid.close();

    const greeted = liveAtCursorTwo();
    greeted.streams[0].deliver("{");
    assertStopped(greeted, /malformed stream envelope/);
    greeted.close();
  });

  it("stops a greeted snapshot or patch whose cursor the schema rejects, without publishing or reconnecting", () => {
    const snapshot = {
      type: "snapshot",
      rows: [],
      topic: "dashboard-day",
      position: 0,
      cursor: "pc:0",
      payload: dayOf([surfaceOf(3)], "pc:1"),
    };
    const patch = { ...replacePatch("pc:2", 2), cursor: "not-a-cursor" };
    for (const envelope of [snapshot, patch]) {
      const harness = subscribe();
      harness.streams[0].push(hello("pc:1"));
      harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
      const published = harness.days.length;
      harness.streams[0].push(envelope);
      const state = harness.states.at(-1);
      assert.equal(state?.state, "stopped");
      if (state?.state !== "stopped") continue;
      assert.equal(state.error?.kind, "protocol");
      assert.match(state.error?.message ?? "", /malformed stream envelope/);
      assert.match(state.error?.message ?? "", /projection cursor must be pc:<positive integer>/);
      assert.doesNotMatch(state.error?.message ?? "", /envelope carries malformed cursor/);
      assert.equal(harness.days.length, published);
      assert.deepEqual(harness.scheduled, []);
      assert.equal(harness.streams.length, 1);
      harness.close();
    }
  });

  it("greets an open stream on hello without reporting a new subscription state", () => {
    const harness = subscribe();
    harness.streams[0].push(hello("pc:1"));
    assert.deepEqual(harness.states, [{ state: "connecting" }]);
    harness.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(1)]));
    assert.equal(harness.days.length, 1);
    assert.equal(harness.days[0].queueSurfaces[0].rowRevision, 1);
    harness.close();
  });

  it("keeps health on a replacement hello and clears the held baseline only when authority differs", () => {
    const same = liveAtCursorTwo();
    same.streams[0].push({ type: "health", state: "live" });
    same.streams[0].push(hello("pc:1", 7));
    same.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(9)]));
    assert.equal(same.days.length, 2);
    assert.deepEqual(same.states.at(-1), { state: "live" });
    assert.equal(same.streams.length, 1);
    same.close();

    const changed = liveAtCursorTwo();
    changed.streams[0].push({ type: "health", state: "degraded" });
    changed.streams[0].push(hello("pc:1", 8));
    changed.streams[0].push(snapshotEnvelope("pc:1", [surfaceOf(5)], 8));
    assert.equal(changed.days.length, 3);
    assert.equal(changed.days[2].queueSurfaces[0].rowRevision, 5);
    assert.deepEqual(changed.states.at(-1), { state: "degraded" });
    assert.equal(changed.streams.length, 1);
    changed.close();
  });

  it("refuses health, snapshot, patch, reset, and publication before hello", () => {
    const envelopes = [
      { type: "health", state: "live" },
      snapshotEnvelope("pc:1", [surfaceOf(1)]),
      replacePatch("pc:1", 1),
      { type: "reset-required", reason: "cursor-expired", cursor: "pc:1" },
      publicationEnvelope(),
    ];
    for (const envelope of envelopes) {
      const harness = subscribe();
      harness.streams[0].push(envelope);
      assertStopped(harness, /day-stream-hello-missing/);
      assert.equal(harness.days.length, 0);
      harness.close();
    }
  });

  it("reports live, degraded, and reconnecting health without opening another stream", () => {
    const harness = subscribe();
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push(snapshotEnvelope("pc:1", []));
    for (const state of ["live", "degraded", "reconnecting"] as const) {
      harness.streams[0].push({ type: "health", state });
      assert.deepEqual(harness.states.at(-1), { state });
    }
    assert.equal(harness.streams.length, 1);
    assert.deepEqual(harness.scheduled, []);
    harness.close();
  });

  it("clears the held baseline and reconnects without resume when the server requires a reset", () => {
    const harness = liveAtCursorTwo();
    harness.streams[0].push({ type: "reset-required", reason: "generation-changed", cursor: "pc:2" });
    assert.deepEqual(harness.states.at(-1), { state: "connecting" });
    assert.deepEqual(harness.scheduled, [0]);
    harness.runScheduled();
    assert.equal(harness.streams.length, 2);
    assert.equal(harness.streams[1].lastEventId, undefined);
    assert.equal(harness.streams[1].lastProjectionGeneration, undefined);
    harness.close();
  });

  it("stops a publication whose day, descriptor, or generation differs from the greeting", () => {
    for (const overrides of [{ day: "2026-08-02" }, { descriptorHash: "c".repeat(64) }, { projectionGeneration: 8 }]) {
      const harness = subscribe(true);
      harness.streams[0].push(hello("pc:1"));
      harness.streams[0].push(snapshotEnvelope("pc:1", []));
      harness.streams[0].push({ type: "health", state: "live" });
      harness.streams[0].push(publicationEnvelope(overrides));
      assertStopped(harness, /notification-publication-authority-mismatch/);
      assert.equal(harness.publications.length, 0);
      harness.close();
    }
  });

  it("stops a publication with no held snapshot or while health is not live", () => {
    const noHeld = subscribe(true);
    noHeld.streams[0].push(hello("pc:1"));
    noHeld.streams[0].push(publicationEnvelope());
    assertStopped(noHeld, /notification-publication-baseline-missing/);
    noHeld.close();

    const degraded = subscribe(true);
    degraded.streams[0].push(hello("pc:1"));
    degraded.streams[0].push(snapshotEnvelope("pc:1", []));
    degraded.streams[0].push({ type: "health", state: "degraded" });
    degraded.streams[0].push(publicationEnvelope());
    assertStopped(degraded, /notification-publication-baseline-missing/);
    assert.equal(degraded.publications.length, 0);
    degraded.close();
  });

  it("ignores a publication when the subscription was not given a publication listener", () => {
    const harness = subscribe(false);
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push(snapshotEnvelope("pc:1", []));
    harness.streams[0].push({ type: "health", state: "live" });
    harness.streams[0].push(publicationEnvelope());
    assert.deepEqual(harness.states.at(-1), { state: "live" });
    assert.equal(harness.publications.length, 0);
    assert.equal(harness.streams.length, 1);
    harness.close();
  });

  it("stops a publication for a different actor", () => {
    const harness = subscribe(true);
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push(snapshotEnvelope("pc:1", []));
    harness.streams[0].push({ type: "health", state: "live" });
    const base = publicationEnvelope();
    const publication = base.publication;
    if (typeof publication !== "object" || publication === null || !("notification" in publication)) {
      throw new Error("publication fixture is missing its notification");
    }
    const notification = publication.notification;
    if (typeof notification !== "object" || notification === null) {
      throw new Error("publication fixture notification is not an object");
    }
    harness.streams[0].push(publicationEnvelope({
      publication: { ...publication, actorId: "other-operator", notification: { ...notification, actorId: "other-operator" } },
      listed: { ...notification, actorId: "other-operator" },
    }));
    assertStopped(harness, /notification-publication-actor-mismatch/);
    assert.equal(harness.publications.length, 0);
    harness.close();
  });

  it("records a publication once and ignores a repeated source id", () => {
    const harness = subscribe(true);
    harness.streams[0].push(hello("pc:1"));
    harness.streams[0].push(snapshotEnvelope("pc:1", []));
    harness.streams[0].push({ type: "health", state: "live" });
    harness.streams[0].push(publicationEnvelope());
    harness.streams[0].push(publicationEnvelope());
    assert.equal(harness.publications.length, 1);
    assert.equal(harness.publications[0].publication.sourceId, "a".repeat(64));
    assert.deepEqual(harness.publications[0].target, { kind: "storage" });
    assert.equal(harness.publications[0].listed.notificationId, PUBLISHED_ROW.notificationId);
    assert.deepEqual(harness.states.at(-1), { state: "live" });
    harness.close();
  });

  it("admits publications replayed after health: live on a resume without moving the held cursor (section 5 example)", async () => {
    const harness = subscribe(true);
    harness.streams[0].push(hello("pc:19"));
    harness.streams[0].push(snapshotEnvelope("pc:19", []));
    harness.streams[0].push({ type: "health", state: "live" });
    harness.streams[0].push({ type: "change", topic: "dashboard-day", cursor: "pc:20", after: "pc:19", position: 0, rows: [] });
    harness.streams[0].push(publicationEnvelope({ cursor: "pc:21" }));
    assert.equal(harness.publications.length, 1);
    harness.streams[0].eof();
    await tick();
    harness.runScheduled();
    assert.equal(harness.streams[1].lastEventId, "pc:20", "a publication does not move the cursor the stream resumes from");
    harness.streams[1].push(hello("pc:22"));
    harness.streams[1].push({ type: "health", state: "live" });
    harness.streams[1].push(publicationEnvelope({ cursor: "pc:21" }));
    assert.equal(harness.publications.length, 1, "s1 was already admitted");
    const s2 = publicationEnvelope({ cursor: "pc:22" });
    const s2Publication = s2.publication;
    if (typeof s2Publication !== "object" || s2Publication === null) throw new Error("publication fixture is missing");
    harness.streams[1].push({ ...s2, publication: { ...s2Publication, sourceId: "c".repeat(64) } });
    assert.equal(harness.publications.length, 2);
    harness.streams[1].push({ type: "change", topic: "dashboard-day", cursor: "pc:23", after: "pc:20", position: 0, rows: [] });
    assert.equal(harness.streams.length, 2, "the handoff after the replay is no gap");
    assert.deepEqual(harness.states.at(-1), { state: "live" });
    harness.close();
  });
});
