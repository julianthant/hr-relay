import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { makeLogFoldedWorld } from "../../../../support/helpers/backend/log-folded-world.js";
import { createRunQueueProjection } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { runningWorkerView } from "../../../../support/helpers/backend/fake-worker-port.js";
import type { WorkerMemberView } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import assert from "node:assert/strict";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createDashboardStreamHub, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { applyDashboardDayPatch } from "../../../../../src/dashboard/client/index.js";
import type { DashboardDayWire } from "../../../../../src/models/dashboard/projection.js";
import type { DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { NotificationRecordSchema } from "../../../../../src/models/notifications/notifications.js";
import { makeWorld, uuidOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

export const profileFixtures = createProfileFixtureSet();

export const worlds: DashboardWorld[] = [];
export const hubs: DashboardStreamHub[] = [];
const workers = new Map<DashboardWorld["database"], Map<string, WorkerMemberView>>();

export const VALIDATING_BACKFILL_GAPS = {
  detected: (input: unknown) => Promise.resolve({
    published: false as const,
    gap: BackfillGapObservationSchema.parse(input),
  }),
};

export async function harness(nativeWorkers = false): Promise<{ w: DashboardWorld; hub: DashboardStreamHub }> {
  const original = await makeLogFoldedWorld({ profileFixture: profileFixtures.create });
  const projection = nativeWorkers ? createRunQueueProjection({
    timeline: original.timeline, reader: original.runReader, stateRoot: original.stateRoot, clock: original.clock,
    appVersion: "0.1.0", descriptorSetHash: original.projection.descriptorSetHash(),
    ledger: createTransactionHistory(original.database.authority),
    authority: { ...original.authority,
      listWorkerSlots: () => original.database.authority.workerSlots.list(),
      listWorkerRuns: workerId => original.database.authority.runs.listByWorker(workerId),
      workerMembers: () => [...workers.get(original.database)?.values() ?? []],
      listWorkerPools: () => original.database.authority.workerPools.list(),
    }, descriptors: { resolve: workflow => workflow === personLookupDescriptor.id ? personLookupDescriptor : undefined },
  }) : original.projection;
  const w: DashboardWorld = nativeWorkers ? { ...original, projection, writer: { emit: event => {
    original.writer.emit(event); projection.ingestFromTimeline(); projection.ingestAuthority();
  } } } : original;
  worlds.push(w);
  const hub = createDashboardStreamHub({
    projection: w.projection,
    maxPending: 4,
    backfillGaps: VALIDATING_BACKFILL_GAPS,
  });
  hubs.push(hub);
  return { w, hub };
}

export async function disposeReplayResources() {
  for (const hub of hubs.splice(0)) hub.close();
  workers.clear();
  for (const w of worlds.splice(0)) await w.dispose();
}

export function admitOwnedWorker(w: DashboardWorld) {
  const slot = w.database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, personLookupDescriptor.id, 1, w.clock.now().toISOString()));
  const owned = workers.get(w.database) ?? new Map<string, WorkerMemberView>();
  owned.set(slot.workerId, runningWorkerView(slot)); workers.set(w.database, owned);
  return { slot, owned };
}

export async function drain(connection: { readonly pending: number; next(): Promise<DashboardStreamEnvelope | undefined> }): Promise<DashboardStreamEnvelope[]> {
  const out: DashboardStreamEnvelope[] = [];
  while (connection.pending > 0) {
    const envelope = await connection.next();
    if (envelope === undefined) break;
    out.push(envelope);
  }
  return out;
}

export function applyEnvelope(day: DashboardDayWire | undefined, envelope: DashboardStreamEnvelope): DashboardDayWire | undefined {
  if (envelope.type === "snapshot" && envelope.topic === "dashboard-day") return envelope.payload;
  if (envelope.type === "change" && envelope.day !== undefined) {
    if (day === undefined) assert.fail("change arrived before any snapshot");
    return applyDashboardDayPatch(day, envelope.day);
  }
  return day;
}

export async function observedGapHarness() {
  const w = await makeWorld({ profileFixture: profileFixtures.create });
  worlds.push(w);
  const observed: unknown[] = [];
  const hub = createDashboardStreamHub({
    projection: w.projection,
    backfillGaps: {
      detected: (input: unknown) => {
        observed.push(input);
        return Promise.resolve({ published: false as const, gap: BackfillGapObservationSchema.parse(input) });
      },
    },
  });
  hubs.push(hub);
  return { w, hub, observed };
}

export function gapNotification(w: DashboardWorld) {
  return NotificationRecordSchema.parse({
    notificationId: uuidOf(7001),
    actorId: "local-operator",
    dedupeFingerprint: "a".repeat(64),
    trigger: "backfill-gap",
    channel: "ping",
    status: "unread",
    snooze: { state: "not-snoozed" },
    title: "Notification history is incomplete",
    summary: "event-stream history gap",
    links: [],
    count: 1,
    lastSeenAt: w.clock.now().toISOString(),
    version: 1,
    createdAt: w.clock.now().toISOString(),
    updatedAt: w.clock.now().toISOString(),
  });
}
