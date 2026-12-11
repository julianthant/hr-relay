import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import type { NotificationObservationStatus } from "../../../../../src/backend/runs/notifications/observation.js";
import type { DashboardStreamEnvelope, StreamRow } from "../../../../../src/models/dashboard/subscription.js";
import { DAY, makeWorld, queuedEventOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

const worlds: DashboardWorld[] = [], hubs: DashboardStreamHub[] = [];
afterEach(async () => { for (const hub of hubs.splice(0)) hub.close(); for (const world of worlds.splice(0)) await world.dispose(); });

const READY: NotificationObservationStatus = { state: "ready", pending: 0 };
const FAILED: NotificationObservationStatus = { state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 1 };

async function setup() {
  const world = await makeWorld(); worlds.push(world);
  let status: NotificationObservationStatus = READY, throws = false;
  const listeners = new Set<() => void>();
  const timers: { delayMs: number; task: () => void; cancelled: boolean }[] = [];
  const hub = createDashboardStreamHub({
    projection: world.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    notificationStatus: {
      read: () => { if (throws) throw new Error("status read failed"); return status; },
      onChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    schedule: (delayMs, task) => { const timer = { delayMs, task, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
  }); hubs.push(hub);
  return {
    world, hub,
    move: (next: NotificationObservationStatus) => { status = next; for (const listener of [...listeners]) listener(); },
    failReads: (value: boolean) => { throws = value; },
    fire: () => { const due = timers.splice(0).filter(timer => !timer.cancelled); for (const timer of due) timer.task(); return due; },
    listeners,
  };
}

const statusOf = (envelope: DashboardStreamEnvelope | undefined): StreamRow["value"] | undefined => {
  if (envelope?.type !== "snapshot" && envelope?.type !== "change") return undefined;
  return envelope.rows.find(row => row.model === "notification-status")?.value;
};

it("carries the status row in the snapshot and rides a rows-only change when the status moves", async () => {
  const { hub, move } = await setup();
  const connection = await hub.connect({ day: DAY });
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
  assert(snapshot?.type === "snapshot");
  assert.deepEqual(snapshot.rows, [{ model: "notification-status", key: "local-operator", value: { state: "available", value: READY } }]);

  move(FAILED);

  const change = await connection.next();
  assert(change?.type === "change");
  assert.equal(change.day, undefined, "a status change carries no day part");
  assert.equal(change.after, snapshot.cursor);
  assert.deepEqual(statusOf(change), { state: "available", value: FAILED });
  assert.equal(connection.pending, 0);
  connection.close();
});

it("carries the status row in a resumed handoff", async () => {
  const { world, hub } = await setup();
  const first = await hub.connect({ day: DAY });
  const held = world.projection.cursor();
  first.close();
  const resumed = await hub.connect({ day: DAY, lastEventId: held, lastProjectionGeneration: world.projection.generation() });
  const handoff = resumed.initial.at(-1);
  assert(handoff?.type === "change");
  assert.deepEqual(statusOf(handoff), { state: "available", value: READY });
  resumed.close();
});

it("sends a first status that cannot be read as unavailable and the retry's value 5 s later", async () => {
  const { hub, failReads, fire } = await setup();
  failReads(true);
  const connection = await hub.connect({ day: DAY });
  const first = statusOf(connection.initial.find(envelope => envelope.type === "snapshot"));
  assert.equal(first?.state, "unavailable");
  failReads(false);

  const due = fire();
  assert.deepEqual(due.map(timer => timer.delayMs), [5_000]);

  const retried = await connection.next();
  assert(retried?.type === "change");
  assert.deepEqual(statusOf(retried), { state: "available", value: READY });
  assert.equal(fire().length, 0, "an available status is not read again");
  connection.close();
});

it("sends an update that cannot be read as unavailable, then the retried value", async () => {
  const { hub, move, failReads, fire } = await setup();
  const connection = await hub.connect({ day: DAY });
  failReads(true);
  move(FAILED);
  const failed = await connection.next();
  assert.equal(statusOf(failed)?.state, "unavailable");
  failReads(false);
  fire();
  const retried = await connection.next();
  assert.deepEqual(statusOf(retried), { state: "available", value: FAILED });
  connection.close();
});

it("stops retrying once no connection is owed the status and drops its listener on close", async () => {
  const { hub, failReads, fire, listeners } = await setup();
  failReads(true);
  const connection = await hub.connect({ day: DAY });
  connection.close();
  fire();
  assert.equal(fire().length, 0);
  hub.close();
  assert.equal(listeners.size, 0);
});

it("delivers a recovery to a connection owed it when another connection's handoff reads the good status first", async () => {
  const { hub, failReads, fire } = await setup();
  failReads(true);
  const first = await hub.connect({ day: DAY });
  assert.equal(statusOf(first.initial.find(envelope => envelope.type === "snapshot"))?.state, "unavailable");
  failReads(false);

  const second = await hub.connect({ day: DAY });
  assert.deepEqual(statusOf(second.initial.find(envelope => envelope.type === "snapshot")), { state: "available", value: READY });

  const recovered = await first.next();
  assert(recovered?.type === "change");
  assert.deepEqual(statusOf(recovered), { state: "available", value: READY }, "the owed connection hears the recovery the new connection read");
  assert.equal(second.pending, 0, "a connection that read the good status is not sent it again");
  assert.equal(fire().length, 0, "no retry is left once every connection holds a good status");
  first.close(); second.close();
});

it("keeps retrying for a connection still owed a good status while another reads one", async () => {
  const { hub, failReads, fire } = await setup();
  failReads(true);
  const first = await hub.connect({ day: DAY });
  const second = await hub.connect({ day: DAY });
  assert.equal(statusOf(second.initial.find(envelope => envelope.type === "snapshot"))?.state, "unavailable");
  second.close();
  assert.equal(fire().length, 1, "the retry survives a closed connection while another is still owed");
  const still = await first.next();
  assert.equal(statusOf(still)?.state, "unavailable");
  failReads(false);
  fire();
  assert.deepEqual(statusOf(await first.next()), { state: "available", value: READY });
  assert.equal(fire().length, 0);
  first.close();
});

it("frames the handoff snapshot while the status read is pending and hands the row in the change after it", async () => {
  const world = await makeWorld(); worlds.push(world);
  const reads: PromiseWithResolvers<NotificationObservationStatus>[] = [];
  const hub = createDashboardStreamHub({
    projection: world.projection,
    backfillGaps: { detected: () => { throw new Error("no gap is expected"); } },
    notificationStatus: {
      read: () => { const read = Promise.withResolvers<NotificationObservationStatus>(); reads.push(read); return read.promise; },
      onChange: () => () => undefined,
    },
  }); hubs.push(hub);
  const connection = await hub.connect({ day: DAY });
  const snapshot = connection.initial.find(envelope => envelope.type === "snapshot");
  assert(snapshot?.type === "snapshot", "the snapshot does not wait for the status read");
  assert.equal(statusOf(snapshot), undefined);
  assert.equal(reads.length, 1);
  reads[0]?.resolve(READY);
  let change = await connection.next();
  while (change !== undefined && statusOf(change) === undefined) change = await connection.next();
  assert(change?.type === "change");
  assert.equal(change.after, snapshot.cursor);
  assert.deepEqual(statusOf(change), { state: "available", value: READY });
  connection.close();
});

it("resets a full outbox when a replacement snapshot defers its status read", async () => {
  const world = await makeWorld(); worlds.push(world);
  const status = Promise.withResolvers<NotificationObservationStatus>();
  const frame = Promise.withResolvers<void>();
  let readStatus: () => NotificationObservationStatus | Promise<NotificationObservationStatus> = () => READY;
  let changed: () => void = () => assert.fail("missing status listener");
  const hub = createDashboardStreamHub({ projection: world.projection, maxPending: 2,
    backfillGaps: { detected: () => assert.fail("unexpected backfill gap") },
    notificationStatus: { read: () => readStatus(), onChange: listener => { changed = listener; return () => undefined; } } });
  hubs.push(hub);
  const connection = await hub.connect({ day: DAY });
  assert.deepEqual(connection.initial.map(envelope => envelope.type), ["hello", "snapshot", "health"]);
  const requestDay = world.projection.requestDashboardDay.bind(world.projection);
  const request = vi.spyOn(world.projection, "requestDashboardDay").mockImplementationOnce(async (...args) => {
    await frame.promise;
    return requestDay(...args);
  });
  try {
    changed();
    assert.equal(connection.pending, 1, "one change waits for the non-reading subscriber");
    readStatus = () => status.promise;
    queuedEventOf(world, { seed: 1 });
    assert.equal(request.mock.calls.length, 1);
    assert.equal(connection.pending, 2, "the pending replacement takes the last slot");

    frame.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(connection.pending, 1, "the deferred row overflows the queue before the subscriber reads again");
    assert.deepEqual(await connection.next(), { type: "reset-required", reason: "cursor-expired", cursor: world.projection.cursor() });
    status.resolve(READY);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(connection.pending, 0, "the released status read cannot send an update after reset");
  } finally {
    frame.resolve();
    status.resolve(READY);
    request.mockRestore();
    connection.close();
  }
});
