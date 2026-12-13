import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createNotificationInbox } from "../../../../../src/backend/runs/notifications/inbox.js";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { applyDashboardDayPatch } from "../../../../../src/dashboard/client/index.js";
import { notificationSourceEventOf, notificationWireOf } from "../../../../../src/models/dashboard/notification-wire.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import { NotificationPublicationWireSchema, type DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { DAY, claimEventOf, makeWorld, queuedEventOf, taskEventsOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

const MAX_PENDING = 4;
const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => { for (const hub of hubs.splice(0)) hub.close(); for (const world of worlds.splice(0)) await world.dispose(); });
const event = { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "a".repeat(64) };

async function setup() {
  const world = await makeWorld(); worlds.push(world);
  const inbox = createNotificationInbox({ authority: world.database, clock: world.clock, ids: sequentialIdFactory("f"), runReader: world.runReader, actorId: "local-operator" });
  const hub = createDashboardStreamHub({ projection: world.projection, maxPending: MAX_PENDING, retention: 256,
    backfillGaps: { detected: input => Promise.resolve({ published: false, gap: BackfillGapObservationSchema.parse(input) }) },
    notificationPublications: { subscribe: callback => inbox.onPublication(callback), project: publication => {
      const wire = NotificationPublicationWireSchema.parse({ sourceId: publication.sourceId, actorId: publication.notification.actorId, durable: publication.durable,
        notification: notificationWireOf(publication.notification, world.clock.nowMs(), { state: "not-applicable" }, notificationSourceEventOf(publication.notification, { actorId: publication.notification.actorId, notificationId: publication.notification.notificationId, event: publication.event, adopted: false })) });
      return { publication: wire, listed: wire.notification };
    }, target: () => ({ kind: "storage" }) },
  }); hubs.push(hub);
  queuedEventOf(world, { seed: 1 });
  claimEventOf(world, 1);
  const first = await hub.connect({ day: DAY });
  const snapshot = first.initial.find(envelope => envelope.type === "snapshot");
  assert(snapshot?.type === "snapshot");
  first.close();
  // More retained entries above the held cursor than the live bound admits, a publication among them.
  for (let step = 0; step < MAX_PENDING; step += 1) taskEventsOf(world, 1, `retained-${String(step)}`);
  await inbox.publish(event, { identity: "b".repeat(64), occurredAt: world.clock.now().toISOString() });
  taskEventsOf(world, 1, "retained-last");
  // The reader stays paused: nothing calls next() until the test drains.
  const resumed = await hub.connect({ day: DAY, lastEventId: snapshot.cursor, lastProjectionGeneration: world.projection.generation() });
  return { world, held: snapshot, resumed };
}

// The hello names the head at connect, so ordering starts after it.
const cursorOf = (envelope: DashboardStreamEnvelope): number | undefined => "cursor" in envelope ? Number(envelope.cursor.slice(3)) : undefined;

describe("dashboard stream retained replay", () => {
  it("hands a paused reconnect its retained entries on demand, in cursor order, and converges to a fresh read", async () => {
    const { world, held, resumed } = await setup();
    const hello = resumed.initial[0];
    assert.ok(hello?.type === "hello");
    assert.equal(hello.cursor, world.projection.cursor());
    assert.equal(resumed.initial.length, 1 + MAX_PENDING, "the hello and at most maxPending replayed envelopes go out before demand");
    assert(resumed.pending > 0, "the rest of the replay waits for demand");
    // Live arrivals within the bound queue behind the held replay without a reset.
    for (let step = 0; step < 2; step += 1) taskEventsOf(world, 1, `live-${String(step)}`);

    const delivered = [...resumed.initial];
    while (resumed.pending > 0) {
      const envelope = await resumed.next();
      if (envelope === undefined) break;
      delivered.push(envelope);
    }
    assert.equal(delivered.some(({ type }) => type === "reset-required"), false);
    assert.equal(delivered.filter(({ type }) => type === "notification-publication").length, 1, "the retained publication is replayed");
    assert(delivered.filter(({ type }) => type === "change").length > MAX_PENDING, "the replay outruns the live bound");

    const cursors = delivered.slice(1).map(cursorOf).filter(cursor => cursor !== undefined);
    assert.deepEqual(cursors, [...cursors].sort((a, b) => a - b), "cursor order holds across replay, handoff and live");
    let after = held.cursor;
    let local: DashboardDayWire = held.payload;
    for (const envelope of delivered) {
      if (envelope.type !== "change") continue;
      assert.equal(envelope.after, after, "each change follows the one before it");
      after = envelope.cursor;
      if (envelope.day !== undefined) local = applyDashboardDayPatch(local, envelope.day);
    }
    const fresh = world.projection.buildDashboardDayWire(DAY);
    assert.deepEqual({ ...local, snapshotCursor: "pc:1" }, { ...fresh, snapshotCursor: "pc:1" });
    resumed.close();
  });

  it("keeps the live bound while a paused reconnect holds its replay", async () => {
    const { world, resumed } = await setup();
    for (let step = 0; step <= MAX_PENDING; step += 1) taskEventsOf(world, 1, `live-${String(step)}`);
    assert.equal(resumed.pending, 1, "maxPending + 1 live arrivals collapse the held replay to one reset");
    const reset = await resumed.next();
    assert(reset?.type === "reset-required");
    assert.equal(reset.reason, "cursor-expired");
    assert.equal(reset.cursor, world.projection.cursor());
    resumed.close();
  });
});
