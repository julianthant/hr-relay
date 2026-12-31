import { instantOffsetOf } from "./dashboard-run-seeds.js";
import { WorkerSlotRecordSchema, type WorkerSlotRecord } from "../../../../src/models/run/worker-slot.js";
import type { WorkerMemberView } from "../../../../src/backend/runtime/workers/worker-pool.js";
import { WorkerActivitySchema, type WorkerActivity } from "../../../../src/backend/runtime/workers/worker-messages.js";
import { workerPoolMember } from "../../../../src/models/run/worker-slot.js";
import type { AuthorityDatabase } from "../synthetic-database-admission.js";
import { type RunSessionRecord } from "../../../../src/models/run/session.js";
import { z } from "zod";
import { NotificationRecordSchema } from "../../../../src/models/notifications/notifications.js";
import type { RunResultRecord } from "../../../../src/models/run/result.js";
import { type RunRecord } from "../../../../src/models/run/record.js";
import { WorkerPoolRecordSchema, type WorkerPoolRecord } from "../../../../src/models/run/worker-pool.js";
import { type RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { type FailureRecord } from "../../../../src/models/trust/failure.js";
import { GateResultRecordSchema, type GateResultRecord } from "../../../../src/models/workflow/gates.js";
import type { RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";
import type { TimelineEventRecord } from "../../../../src/models/events/timeline.js";
import type { WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import type { createRunQueueProjection } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import type { QueueParent } from "../../../../src/models/dashboard/queue-parent.js";

export type NotificationRecord = z.infer<typeof NotificationRecordSchema>;

export interface AuthorityFake {
  queueParents: Parameters<typeof createRunQueueProjection>[0]["authority"]["queueParents"];
  runStateFacts: Parameters<typeof createRunQueueProjection>[0]["authority"]["runStateFacts"];
  readonly records: Map<string, RunRecord>;
  readonly checkpoints: Map<string, RunCheckpointRecord>;
  getRun(runId: string): RunRecord | undefined;
  readonly results: Map<string, RunResultRecord>;
  readRunResult(runId: string): RunResultRecord | undefined;
  readReplayEvent(eventId: string, runId: string): TimelineEventRecord | undefined;
  put(record: RunRecord): void;
  putCheckpoint(record: RunCheckpointRecord): void;
  listCheckpoints(workflowId: string, itemId: string): readonly RunCheckpointRecord[];
  latestCheckpoint(workflowId: string, itemId: string, nodeId: string): RunCheckpointRecord | undefined;
  readonly notifications: NotificationRecord[];
  listNotificationCheckpoints(workflowId: string, itemId: string, nodeId: string, attempt: number): readonly RunCheckpointRecord[];

  readonly failures: Map<string, FailureRecord>;
  getFailure(failureId: string): FailureRecord | undefined;

  readonly receipts: Map<string, RunEvidenceReceipt>;
  getReceipt(runId: string): RunEvidenceReceipt | undefined;
  readonly writeIntents: Map<string, WriteIntentRecord>;
  getWriteIntent(writeIntentId: string): WriteIntentRecord | undefined;
  putWriteIntent(record: WriteIntentRecord): void;

  readonly gateResults: GateResultRecord[];
  listGateResults(runId: string): readonly GateResultRecord[];
  putGateResult(record: unknown): void;

  readonly workerSlots: Map<string, WorkerSlotRecord>;
  listWorkerSlots(): readonly WorkerSlotRecord[];
  listWorkerRuns(workerId: string): readonly RunRecord[];
  putWorkerSlot(record: unknown): void;
  readonly members: Map<string, WorkerMemberView>;
  workerMembers(): readonly WorkerMemberView[];
  putWorkerMember(view: WorkerMemberView): void;

  readonly workerPools: Map<string, WorkerPoolRecord>;
  listWorkerPools(): readonly WorkerPoolRecord[];
  readonly batches: Map<string, RunSessionRecord>;
  listRunBatches(): readonly RunSessionRecord[];
  getRunBatch(id: string): RunSessionRecord | undefined;
  putWorkerPool(record: unknown): void;
}

function queueParents(records: AuthorityFake["records"]): AuthorityFake["queueParents"] {
  return envelopes => {
    const parents = new Set(envelopes.flatMap(envelope => envelope.parent === undefined ? [] : [envelope.parent.runId]));
    const facts = new Map<string, QueueParent | null>();
    for (const run of records.values()) {
      const parent = run.envelope.parent;
      if (parent === undefined || !parents.has(parent.runId)) continue;
      facts.set(run.envelope.runId, { runId: parent.runId, visibility: run.envelope.shape === "operation-member" ? "inline" : "linked" });
    }
    for (const envelope of envelopes) if (envelope.parent === undefined) facts.set(envelope.runId, null);
    return facts;
  };
}

function workerState(records: AuthorityFake["records"]): Pick<AuthorityFake, "workerSlots" | "listWorkerSlots" | "listWorkerRuns" | "putWorkerSlot" | "members" | "workerMembers" | "putWorkerMember" | "workerPools" | "listWorkerPools" | "putWorkerPool"> {
  const workerSlots = new Map<string, WorkerSlotRecord>();
  const members = new Map<string, WorkerMemberView>();
  const workerPools = new Map<string, WorkerPoolRecord>();
  return {
    workerSlots,
    listWorkerSlots: () => [...workerSlots.values()].sort((a, b) => a.workerId.localeCompare(b.workerId)),
    listWorkerRuns: workerId => [...records.values()].filter(run => "workerId" in run.lifecycle && run.lifecycle.workerId === workerId),
    putWorkerSlot: record => { const member = WorkerSlotRecordSchema.parse(record); workerSlots.set(member.workerId, member); },
    members,
    workerMembers: () => [...members.values()],
    putWorkerMember: view => { members.set(view.member.workerId, view); },
    workerPools,
    listWorkerPools: () => [...workerPools.values()].sort((a, b) => a.workflow.localeCompare(b.workflow)),
    putWorkerPool: (record) => {
      const pool = WorkerPoolRecordSchema.parse(record);
      workerPools.set(pool.workflow, pool);
    },
  };
}

export function authorityFake(runStateFacts: AuthorityFake["runStateFacts"]): AuthorityFake {
  const records = new Map<string, RunRecord>();
  const results = new Map<string, RunResultRecord>();
  const checkpoints = new Map<string, RunCheckpointRecord>();
  const failures = new Map<string, FailureRecord>();
  const receipts = new Map<string, RunEvidenceReceipt>();
  const writeIntents = new Map<string, WriteIntentRecord>();
  const gateResults: GateResultRecord[] = [];
  const notifications: NotificationRecord[] = [];
  const checkpointKey = (workflowId: string, itemId: string, nodeId: string): string =>
    `${workflowId}\u0000${itemId}\u0000${nodeId}`;
  return {
    records,
    results,
    readRunResult: id => results.get(id),
    readReplayEvent: () => undefined,
    runStateFacts,
    queueParents: queueParents(records),
    checkpoints,
    getRun: (runId) => records.get(runId),
    put: (record) => records.set(record.envelope.runId, record),
    putCheckpoint: (record) =>
      checkpoints.set(checkpointKey(record.workflowId, record.itemId, record.nodeId), record),
    listCheckpoints: (workflowId, itemId) => [...checkpoints.values()].filter(row => row.workflowId === workflowId && row.itemId === itemId),
    latestCheckpoint: (workflowId, itemId, nodeId) =>
      checkpoints.get(checkpointKey(workflowId, itemId, nodeId)),
    notifications,
    listNotificationCheckpoints: (workflowId, itemId, nodeId, attempt) => [...checkpoints.values()].filter(row => row.workflowId === workflowId && row.itemId === itemId && row.nodeId === nodeId && row.attempt === attempt),
    failures,
    getFailure: (failureId) => failures.get(failureId),
    receipts,
    getReceipt: (runId) => receipts.get(runId),
    writeIntents,
    getWriteIntent: (writeIntentId) => writeIntents.get(writeIntentId),
    putWriteIntent: (record) => writeIntents.set(record.writeIntentId, record),
    ...workerState(records),
    batches: new Map<string, RunSessionRecord>(),
    listRunBatches() { return [...this.batches.values()]; },
    getRunBatch(id: string) { return this.batches.get(id); },
    gateResults,
    listGateResults: (runId) => gateResults.filter((record) => record.runId === runId),
    putGateResult: (record) => gateResults.push(GateResultRecordSchema.parse(record)),
  };
}
export function workerMemberOf(authority: AuthorityFake, input: Readonly<{
  workerId?: string;
  state?: WorkerMemberView["state"];
  activity?: Readonly<{ state: WorkerActivity["state"]; runId?: string; waiting?: WorkerActivity["waiting"] }>;
  directive?: "run" | "pause";
  version?: number;
  browsers?: WorkerMemberView["browsers"];
  exit?: WorkerMemberView["exit"];
}> = {}): WorkerMemberView {
  const workerId = input.workerId ?? "person-lookup-worker-1";
  const slot = authority.workerSlots.get(workerId);
  if (slot === undefined) throw new Error(`declare ${workerId} before its member`);
  return { member: workerPoolMember(slot), lifetimeId: "aaaaaaaa-0001-4000-8000-000100000000", version: input.version ?? 0,
    state: input.state ?? "running", directive: input.directive ?? "run", pid: 4242, startedAt: instantOffsetOf(0),
    activity: WorkerActivitySchema.parse(input.activity ?? { state: "idle" }), browsers: input.browsers ?? [], exit: input.exit, held: undefined };
}

export function commitFixtureHealthObservation(database: AuthorityDatabase, observedAt: string): void {
  database.withAuthorityTransaction(({ notificationHealth }) => {
    const previous = notificationHealth.get("disk-space");
    const active = previous?.active !== true;
    notificationHealth.put({ concern: "disk-space", active, occurrence: (previous?.occurrence ?? 0) + Number(active),
      observedAt, createdAt: previous?.createdAt ?? observedAt, samples: [] });
  });
}
