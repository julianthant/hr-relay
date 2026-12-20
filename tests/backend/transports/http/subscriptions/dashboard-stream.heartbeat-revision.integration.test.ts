import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { queueDaySnapshotRun } from "../../../../../src/backend/app/composition/dashboard/operator-projection.js";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createRunQueueProjection, type DashboardDayLane } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { createDashboardStreamHub, type DashboardStreamConnection, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { queryAssistantUsage } from "../../../../../src/backend/assistant/usage-counts.js";
import { applyDashboardDayPatch } from "../../../../../src/dashboard/client/index.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import type { DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, declareProjectionWorker, instantOffsetOf, makeWorld, runRecordOf, uuidOf, workerMemberOf,
  type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

const worlds: DashboardWorld[] = [];
const hubs: DashboardStreamHub[] = [];
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  for (const world of worlds.splice(0)) await world.dispose();
});

const WORKER = "person-lookup-worker-1";
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

interface HeldRead { capture(): string; answer(body: string): void }

function member(version: number, elapsedMs: number, dayOffset: number) {
  return runRecordOf({ seed: 2, parentSeed: 1, shape: "operation-member", claimGeneration: 1, version, enqueuedAt: instantOffsetOf(dayOffset),
    lifecycle: { state: "running", workerId: WORKER, currentNodeId: "lookup", claimedAt: instantOffsetOf(dayOffset),
      heartbeatAt: instantOffsetOf(dayOffset, elapsedMs) } });
}

async function familyStream(memberDayOffset = 0) {
  const journal = { position: 0, runIds: [] as string[] };
  const w = await makeWorld({ runStateFacts: { list: () => [], lastClaim: () => undefined,
    changes: after => ({ position: journal.position, runIds: after === journal.position ? [] : journal.runIds, evidenceRunIds: [] }) } });
  worlds.push(w);
  const leases: { system: "ucpath"; since: string }[] = [];
  declareProjectionWorker(w.authority, WORKER, 1);
  w.authority.putWorkerMember(workerMemberOf(w.authority, { workerId: WORKER, activity: { state: "busy", runId: uuidOf(2) } }));
  Object.assign(w.authority, { requiresDaySnapshot: queueDaySnapshotRun, heldDuoLeases: () => leases });
  w.authority.put(runRecordOf({ seed: 1, shape: "operation" }));
  w.authority.put(member(1, 0, memberDayOffset));
  const deps = { assistantUsage: (from: string, to: string, generatedAt: string) => queryAssistantUsage(w.database, { from, to, generatedAt }),
    timeline: w.timeline, reader: w.runReader, stateRoot: w.stateRoot, clock: w.clock, appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(w.database.authority), authority: w.authority, descriptors: { resolve: () => undefined } };
  const replica = createRunQueueProjection({ ...deps, replica: true });
  const reads: HeldRead[] = [];
  const lane: DashboardDayLane = {
    processRevision: () => 1,
    read(day) {
      const reply = Promise.withResolvers<Readonly<{ body: string; processRevision: number }>>();
      reads.push({ capture: () => { replica.ingestAuthority(); return JSON.stringify(replica.buildLaneDay(day)); },
        answer: body => reply.resolve({ body, processRevision: 1 }) });
      return reply.promise;
    },
  };
  const main = createRunQueueProjection({ ...deps, dayLane: lane });
  main.rebuildFromAuthority();
  replica.rebuildFromAuthority();
  const hub = createDashboardStreamHub({ projection: main, maxPending: 64,
    backfillGaps: { detected: input => Promise.resolve({ published: false as const, gap: BackfillGapObservationSchema.parse(input) }) } });
  hubs.push(hub);
  const heartbeat = (version: number) => {
    w.authority.put(member(version, version * 5_000, memberDayOffset));
    journal.position += 1;
    journal.runIds = [uuidOf(2)];
    main.ingestAuthority();
  };
  return { w, main, hub, reads, leases, heartbeat };
}

async function drain(connection: DashboardStreamConnection): Promise<DashboardStreamEnvelope[]> {
  const out: DashboardStreamEnvelope[] = [];
  while (connection.pending > 0) {
    const envelope = await connection.next();
    if (envelope === undefined) break;
    out.push(envelope);
  }
  return out;
}

function held(envelopes: readonly DashboardStreamEnvelope[], day: DashboardDayWire | undefined): DashboardDayWire | undefined {
  let current = day;
  for (const envelope of envelopes) {
    if (envelope.type === "snapshot") current = envelope.payload;
    else if (envelope.type === "change" && envelope.day !== undefined && current !== undefined) current = applyDashboardDayPatch(current, envelope.day);
  }
  return current;
}

async function openDay(hub: DashboardStreamHub, day: string, reads: readonly HeldRead[]) {
  const opening = hub.connect({ day });
  const first = reads.at(-1);
  assert.ok(first !== undefined);
  first.answer(first.capture());
  const connection = await opening;
  const snapshot = held([...connection.initial, ...await drain(connection)], undefined);
  assert.ok(snapshot !== undefined);
  return { connection, snapshot };
}

it("keeps a delayed lane snapshot's Duo wait when a heartbeat revision follows it on an open stream", async () => {
  const { main, hub, reads, leases, heartbeat } = await familyStream();
  const { connection, snapshot } = await openDay(hub, DAY, reads);
  leases.push({ system: "ucpath", since: instantOffsetOf(0, 1_000) });
  main.reconcileWorkerAuthority();
  await tick();
  const pending = reads.at(-1);
  assert.ok(pending !== undefined && reads.length === 2);
  const delayed = pending.capture();
  heartbeat(2);
  pending.answer(delayed);
  await tick();
  for (const retry of reads.slice(2)) { retry.answer(retry.capture()); await tick(); }
  const day = held(await drain(connection), snapshot);

  const served = day?.queueSurfaces.find(surface => surface.runId === uuidOf(2));
  const current = main.buildDashboardDayWire(DAY).queueSurfaces.find(surface => surface.runId === uuidOf(2));
  assert.equal(current?.status, "awaiting-approval");
  assert.deepEqual(current?.operatorWait, { state: "present", kind: "duo", system: "ucpath", since: instantOffsetOf(0, 1_000) });
  assert.deepEqual(JSON.parse(JSON.stringify(served)), JSON.parse(JSON.stringify(current)));
  assert.equal(served?.rowRevision, 2);
});

it("delivers one inline member's heartbeat to both days holding its row", async () => {
  const { main, hub, reads, heartbeat } = await familyStream(1);
  const memberDay = searchPartitionDay(new Date(instantOffsetOf(1)));
  const holder = await openDay(hub, DAY, reads);
  const member = await openDay(hub, memberDay, reads);
  heartbeat(2);
  assert.equal(reads.length, 2);
  for (const { connection, snapshot } of [holder, member]) {
    assert.equal(snapshot.queueSurfaces.find(row => row.runId === uuidOf(2))?.rowRevision, 1);
    const envelopes = await drain(connection);
    assert.ok(envelopes.some(envelope => envelope.type === "change" && envelope.day?.operation === "advance-queue-revision"));
    const row = held(envelopes, snapshot)?.queueSurfaces.find(row => row.runId === uuidOf(2));
    const expected = main.buildDashboardDayWire(snapshot.day).queueSurfaces.find(row => row.runId === uuidOf(2));
    assert.equal(row?.rowRevision, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(row)), JSON.parse(JSON.stringify(expected)));
  }
});
