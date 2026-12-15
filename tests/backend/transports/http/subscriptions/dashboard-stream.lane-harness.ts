import assert from "node:assert/strict";
import { createRunQueueProjection, type DashboardDayLane, type RunQueueProjectionChange } from "../../../../../src/backend/runs/projections/run-queue-projection.js";
import { createDashboardStreamHub, type DashboardStreamConnection, type DashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createNotificationInbox } from "../../../../../src/backend/runs/notifications/inbox.js";
import type { NotificationObservationStatus } from "../../../../../src/backend/runs/notifications/observation.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { queryAssistantUsage } from "../../../../../src/backend/assistant/usage-counts.js";
import { notificationSourceEventOf, notificationWireOf } from "../../../../../src/models/dashboard/notification-wire.js";
import { NotificationPublicationWireSchema, type DashboardStreamEnvelope } from "../../../../../src/models/dashboard/subscription.js";
import { sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { APP_VERSION, DESCRIPTOR_SET_HASH, makeWorld, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";

export const worlds: DashboardWorld[] = [];
export const hubs: DashboardStreamHub[] = [];

export async function disposeLaneResources() {
  for (const hub of hubs.splice(0)) hub.close();
  for (const world of worlds.splice(0)) await world.dispose();
}

const STORAGE_TARGET = { kind: "storage" } as const;
const STORAGE_EVENT = { kind: "storage-degraded", concern: "disk-space", state: "degraded", diagnosticFingerprint: "a".repeat(64) };
interface LaneRead {
  readonly day: string;
  readonly signal: AbortSignal | undefined;
  readonly initialSnapshot: boolean;
  capture(): Readonly<{ body: string; processRevision: number }>;
  answer(reply: Readonly<{ body: string; processRevision: number }>): void;
}
function projectionDeps(w: DashboardWorld) {
  return {
    assistantUsage: (from: string, to: string, generatedAt: string) => queryAssistantUsage(w.database, { from, to, generatedAt }),
    timeline: w.timeline, reader: w.runReader, stateRoot: w.stateRoot, clock: w.clock, appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH, ledger: createTransactionHistory(w.database.authority), authority: w.authority,
    descriptors: { resolve: () => undefined },
  };
}

function scriptedStatus() {
  const statusReads: PromiseWithResolvers<NotificationObservationStatus>[] = [];
  const statusListeners = new Set<() => void>();
  const timers: { task: () => void; cancelled: boolean }[] = [];
  const status = {
    reads: statusReads,
    move: () => { for (const listener of [...statusListeners]) listener(); },
    settle: async (read: PromiseWithResolvers<NotificationObservationStatus> | undefined, value: NotificationObservationStatus | "unavailable") => {
      assert.ok(read !== undefined, "the hub asked for the status row");
      if (value === "unavailable") read.reject(new Error("status read failed")); else read.resolve(value);
      await new Promise(resolve => setImmediate(resolve));
    },
    armed: () => timers.filter(timer => !timer.cancelled),
  };
  const dependencies = {
    notificationStatus: {
      read: () => { const read = Promise.withResolvers<NotificationObservationStatus>(); statusReads.push(read); return read.promise; },
      onChange: (listener: () => void) => { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
    },
    schedule: (_delayMs: number, task: () => void) => { const timer = { task, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
  };
  return { status, dependencies };
}

function scriptedDay(w: DashboardWorld) {
  const replica = createRunQueueProjection({ ...projectionDeps(w), replica: true });
  const reads: LaneRead[] = [];
  const state = { revision: 1 };
  const lane: DashboardDayLane = {
    processRevision: () => state.revision,
    read(day, request) {
      const reply = Promise.withResolvers<Readonly<{ body: string; processRevision: number }>>();
      reads.push({ day, signal: request.signal, initialSnapshot: request.initialSnapshot === true,
        capture: () => {
          replica.ingestAuthority();
          const built = replica.buildLaneDay(day);
          return { body: JSON.stringify(built), processRevision: state.revision };
        },
        answer: answered => reply.resolve(answered) });
      return reply.promise;
    },
  };
  const main = createRunQueueProjection({ ...projectionDeps(w), dayLane: lane });
  main.ingestFromTimeline(); main.ingestAuthority();
  return { main, reads, state };
}

export async function laneHarness(options: Readonly<{ maxPending?: number; status?: true; positioned?: true; retention?: number }> = {}) {
  const { status, dependencies } = scriptedStatus();
  const w = await makeWorld();
  worlds.push(w);
  const { main, reads, state } = scriptedDay(w);
  const changes: RunQueueProjectionChange[] = [];
  main.onChange(change => changes.push(change));
  const inbox = createNotificationInbox({ authority: w.database, clock: w.clock, ids: sequentialIdFactory("f"), runReader: w.runReader, actorId: "local-operator" });
  let listChanged: () => void = () => assert.fail("missing list listener");
  const list = () => w.database.authority.notifications.listByActor("local-operator").map(record => notificationWireOf(record, w.clock.nowMs()));
  const proof = Promise.withResolvers<{ rows: ReturnType<typeof list>; position: { generation: number; seq: number } }>();
  const proofSignals: AbortSignal[] = [];
  let seq = 0;
  const sources: string[] = [];
  const hub = createDashboardStreamHub({ projection: main, retention: options.retention, maxPending: options.maxPending ?? 64,
    backfillGaps: { detected: input => Promise.resolve({ published: false as const, gap: BackfillGapObservationSchema.parse(input) }) },
    notificationPublications: { subscribe: callback => inbox.onPublication(callback), project: publication => {
      const wire = NotificationPublicationWireSchema.parse({ sourceId: publication.sourceId, actorId: publication.notification.actorId, durable: publication.durable,
        notification: notificationWireOf(publication.notification, w.clock.nowMs(), { context: { state: "not-applicable" }, sourceEvent: notificationSourceEventOf(publication.notification,
          { actorId: publication.notification.actorId, notificationId: publication.notification.notificationId, event: publication.event, adopted: false }) }) });
      sources.push(wire.sourceId);
      return { publication: wire, listed: wire.notification, position: options.positioned && { generation: 1, seq: ++seq } };
    }, target: () => STORAGE_TARGET },
    notificationList: { read: list,
      readPositioned: options.positioned && (signal => {
        assert(signal);
        proofSignals.push(signal);
        return proof.promise;
      }),
      onChange: listener => {
        listChanged = listener;
        return () => { listChanged = () => assert.fail("closed list listener"); };
      } },
    ...options.status === undefined ? {} : dependencies,
  });
  hubs.push(hub);
  const fold = () => { main.ingestFromTimeline(); main.ingestAuthority(); };
  const publish = async (identity: string) => {
    await inbox.publish(STORAGE_EVENT, { identity: identity.repeat(64), occurredAt: w.clock.now().toISOString() });
    main.ingestAuthority();
  };
  return { w, main, hub, reads, state, changes, fold, publish, status, listChanged, proof, proofSignals, list, sources };
}

export function lastRead(reads: readonly LaneRead[]): LaneRead {
  const read = reads.at(-1);
  if (read === undefined) assert.fail("the hub asked the lane for no day");
  return read;
}
export const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

export async function answerAll(reads: readonly LaneRead[], from = 0): Promise<void> {
  for (let index = from; index < reads.length; index++) {
    const read = reads[index];
    if (read === undefined) continue;
    read.answer(read.capture());
    await tick();
  }
}

export async function drain(connection: DashboardStreamConnection): Promise<DashboardStreamEnvelope[]> {
  const out: DashboardStreamEnvelope[] = [];
  while (connection.pending > 0) {
    const envelope = await connection.next();
    if (envelope === undefined) break;
    out.push(envelope);
  }
  return out;
}
