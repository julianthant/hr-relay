import assert from "node:assert/strict";
import { afterAll, afterEach, it } from "vitest";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { notificationWireOf, type NotificationWire } from "../../../../../src/models/dashboard/notification-wire.js";
import type { DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { DAY, makeWorld, notificationRecordOf, queuedEventOf, uuidOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => { for (const hub of hubs.splice(0)) hub.close(); for (const world of worlds.splice(0)) await world.dispose(); });

async function setup() {
  const w = await makeWorld({ profileFixture: profileFixtures.create });
  worlds.push(w);
  const reads: PromiseWithResolvers<NotificationWire[]>[] = [];
  const listeners = new Set<() => void>();
  const notice = (seed: number) => [notificationWireOf(notificationRecordOf({ seed, title: `Notice ${String(seed)}`, lastSeenAt: w.clock.now().toISOString() }), w.clock.nowMs())];
  const hub = createDashboardStreamHub({
    projection: w.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    notificationList: {
      read: () => {
        const read = Promise.withResolvers<NotificationWire[]>();
        if (reads.length >= 2) read.resolve(notice(2));
        reads.push(read);
        return read.promise;
      },
      onChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
  });
  hubs.push(hub);
  return { w, hub, reads, notice, changed: () => { for (const listener of [...listeners]) listener(); } };
}

const inboxOf = (envelope: DashboardStreamEnvelope | undefined) => {
  if (envelope?.type !== "snapshot" && envelope?.type !== "change") return undefined;
  const row = envelope.rows.find(candidate => candidate.model === "notification-list");
  return row?.value.state === "available" ? row.value.value.map(entry => entry.notificationId) : undefined;
};

it("frames the handoff snapshot before the inbox read answers, then hands the inbox and every later change out in order", async () => {
  const { w, hub, reads, notice, changed } = await setup();
  const connection = await hub.connect({ day: DAY });
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
  assert(snapshot?.type === "snapshot", "the snapshot is framed while the inbox read is still pending");
  assert.equal(reads.length, 1);
  assert.equal(snapshot.rows.some(row => row.model === "notification-list"), false);

  queuedEventOf(w, { seed: 1 });
  changed();
  assert.equal(reads.length, 2);
  reads[1]?.resolve(notice(2));
  reads[0]?.resolve(notice(1));

  const first = await connection.next();
  assert(first?.type === "change");
  assert.equal(first.after, snapshot.cursor);
  assert.deepEqual(inboxOf(first), notice(1).map(entry => entry.notificationId));
  const rest: DashboardStreamEnvelope[] = [];
  while (connection.pending > 0) {
    const envelope = await connection.next();
    if (envelope === undefined) break;
    rest.push(envelope);
  }
  let handed = first.cursor;
  for (const envelope of rest) {
    if (envelope.type === "change") assert.equal(envelope.after, handed, "each change follows the envelope handed before it");
    if (envelope.type === "change" || envelope.type === "snapshot") handed = envelope.cursor;
  }
  assert.ok(rest.some(envelope => (envelope.type === "change" && envelope.day?.target.runId === uuidOf(1))
    || (envelope.type === "snapshot" && envelope.payload.queueSurfaces.some(row => row.runId === uuidOf(1)))), "the day change raised under the inbox read is handed out");
  assert.deepEqual(inboxOf(rest.findLast(envelope => inboxOf(envelope) !== undefined)), notice(2).map(entry => entry.notificationId),
    "the inbox change raised under the first read ends on the newer list");
  connection.close();
});
