import { currentBuildId } from "../../../../../src/backend/runtime/build-id.js";
import { WorkerActivitySchema, type WorkerActivity } from "../../../../../src/backend/runtime/workers/worker-messages.js";
import type { Clock } from "../../../../../src/rules/time/clock.js";
import { admitFixtureSlot, testWorkerLifetime } from "../../../fixtures/run-lifecycle-fixtures.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityDatabase } from "../../../../../src/backend/storage/sqlite/authority-database.js";
import { runClaim, type RunRecord } from "../../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { PersonLookupCanonicalInput } from "../../../../../src/workflows/person-lookup/workflow.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { CONFIG_FINGERPRINT, CONFIG_SNAPSHOT_ID, CONTRACT_FINGERPRINT, INGRESS_SCHEMA_HASH, SEEDED_NOW, WORKFLOW_ID } from "./seeded-identity.js";

export function uuidOf(seed: number): string {
  const digits = String(seed).padStart(12, "0");
  return `${digits.slice(0, 8)}-${digits.slice(8, 12)}-4000-8000-${digits}`;
}

function traceOf(seed: number): string {
  const tick = String(seed % 60).padStart(2, "0");
  return `pl-09${tick}${tick}-${String(seed % 10000).padStart(4, "0")}`;
}

type Shape = "single" | "preview" | "operation" | "operation-member";

interface SeedSpec {
  readonly seed: number;
  readonly title: string;
  readonly shape?: Shape;
  readonly parentSeed?: number;
  readonly enqueued?: boolean;
}

export interface SeedWorld {
  readonly database: AuthorityDatabase;
  readonly authorityPath: string;
  readonly clock: Clock;
  readonly workers: Map<string, WorkerActivity>;
  readonly spans: ReturnType<typeof createTimelineEmitter>;
  readonly notes: ReturnType<typeof createNoteTimelineWriter>;
  readonly leaveQueueEmpty?: boolean;
  readonly omitFailureEvent?: boolean;
}

export function enqueueRun(world: SeedWorld, spec: SeedSpec): RunRecord {
  const runId = uuidOf(spec.seed);
  const traceId = traceOf(spec.seed);
  const shape = spec.shape ?? "single";
  const parent = spec.parentSeed === undefined
    ? undefined
    : { runId: uuidOf(spec.parentSeed), tracePrefix: traceOf(spec.parentSeed), edgeId: "members" };

  const inserted = world.database.withAuthorityTransaction(({ runs, runStateFacts }) => {
    const inserted = runs.enqueue(queuedRecord(world, spec, { runId, traceId, shape, parent }));
    runStateFacts.admit(runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: spec.title, subtitle: null });
    return inserted;
  });

  world.spans.emit({
    t: "run.queued",
    kind: "run",
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    runId,
    attempt: 1,
    traceId,
    spanPath: traceId,
    itemId: inserted.record.envelope.itemId,
    ...(parent === undefined ? {} : { parentRunId: parent.runId }),
    shape,
    priority: "interactive" as const,
    dryRun: false,
    actorId: "local-operator",
    title: spec.title,
    descriptorVersion: personLookupDescriptor.version,
    contractFingerprint: CONTRACT_FINGERPRINT,
    resolvedInstance: { ucpath: "prod", crm: "prod" },
    configFingerprint: CONFIG_FINGERPRINT,
    configSnapshotId: CONFIG_SNAPSHOT_ID,
  });
  return inserted.record;
}

function queuedRecord(world: SeedWorld, spec: SeedSpec, { runId, traceId, shape, parent }: {
  runId: string; traceId: string; shape: Shape; parent: { runId: string; tracePrefix: string; edgeId: string } | undefined;
}) {
  return {
    envelope: {
      runId,
      workflow: WORKFLOW_ID,
      itemId: uuidOf(spec.seed + 5000),
      traceId,
      descriptorVersion: personLookupDescriptor.version,
      contractFingerprint: CONTRACT_FINGERPRINT,
      buildId: currentBuildId(),
      resolvedInstance: { ucpath: "prod", crm: "prod" },
      configFingerprint: CONFIG_FINGERPRINT,
      configSnapshotId: CONFIG_SNAPSHOT_ID,
      ...(parent === undefined ? {} : { parent }),
      shape,
      priority: "interactive" as const,
      dryRun: false,
      attempt: 1,
      enqueuedAt: SEEDED_NOW,
    },
    input: {
      raw: { emplId: "10873698" },
      parsed: {
        schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        protectedBindings: [],
        value: { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false },
      },
      ingressSchemaHash: INGRESS_SCHEMA_HASH,
    },
    lifecycle: { state: "queued" as const },
    claimGeneration: 0,

    runNumber: world.database.authority.runs.nextWorkflowRunNumber(WORKFLOW_ID),
    version: 1,
    createdAt: SEEDED_NOW,
    updatedAt: SEEDED_NOW,
  };
}

export function startRunning(world: SeedWorld, spec: SeedSpec, poolIndex: number, nodeId: string): RunRecord {
  if (!world.database.authority.workerSlots.list(WORKFLOW_ID).some(member => member.poolIndex === poolIndex && member.retiredAt === null)) {
    const slot = world.database.withAuthorityTransaction(repositories => admitFixtureSlot(repositories, WORKFLOW_ID, poolIndex, SEEDED_NOW));
    world.workers.set(slot.workerId, { state: "idle" });
  }
  const { workerId } = testWorkerLifetime(world.database, WORKFLOW_ID, poolIndex);
  if (spec.enqueued !== true) enqueueRun(world, spec);
  const claimed = world.database.authority.runs.claimNext({ workflow: WORKFLOW_ID, workerId, now: SEEDED_NOW });
  if (claimed.state !== "claimed") {
    throw new Error(`seed ${String(spec.seed)} was not claimed by ${workerId}: ${claimed.state}`);
  }
  const runId = claimed.run.envelope.runId;
  if (runId !== uuidOf(spec.seed)) {
    throw new Error(`claimNext took ${runId}, not ${uuidOf(spec.seed)}`);
  }
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const claimFields = { workerId, claimedAt: SEEDED_NOW, heartbeatAt: SEEDED_NOW };

  world.spans.emit({
    t: "run.claimed",
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    runId,
    attempt: 1,
    traceId: claimed.run.envelope.traceId,
    spanPath: claimed.run.envelope.traceId,
    workerId,
  });

  const validating = world.database.authority.runs.transition({
    runId,
    expectedVersion: claimed.run.version,
    claim,
    lifecycle: { state: "validating", ...claimFields },
    now: SEEDED_NOW,
  });
  if (validating.state !== "applied") throw new Error(`run ${runId} did not enter validating`);

  const running = world.database.authority.runs.transition({
    runId,
    expectedVersion: validating.run.version,
    claim,
    lifecycle: { state: "running", ...claimFields, currentNodeId: nodeId },
    now: SEEDED_NOW,
  });
  if (running.state !== "applied") throw new Error(`run ${runId} did not enter running`);
  reportWorker(world, workerId, running.run.envelope.runId);
  return running.run;
}

export function reportWorker(world: SeedWorld, workerId: string, runId?: string): void {
  if (!world.workers.has(workerId)) throw new Error("seeded worker lifetime is absent");
  world.workers.set(workerId, WorkerActivitySchema.parse(runId === undefined ? { state: "idle" } : { state: "busy", runId }));
}

type TaskOutcome = "done" | "failed" | "skipped";

export function taskFacts(world: SeedWorld, run: RunRecord, node: string, outcome?: TaskOutcome): void {
  const { traceId, runId, attempt } = run.envelope;
  const claim = runClaim(run);
  if (claim === undefined) throw new Error("fixture task has no claim");
  const execution = `${traceId}/${node}#1`, at = IsoInstantSchema.parse(SEEDED_NOW);
  world.database.withAuthorityTransaction(({ runStateFacts }) => {
    runStateFacts.step(runId, claim, { kind: "step-started", attempt, execution, at, name: node });
    if (outcome !== undefined) runStateFacts.step(runId, claim, { kind: "step-finished", attempt, execution, at, outcome, notRunReason: null });
  });
}

export function taskSpan(world: SeedWorld, run: RunRecord, node: string, outcome?: TaskOutcome): void {
  taskFacts(world, run, node, outcome);
  const { traceId } = run.envelope;
  const base = {
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    runId: run.envelope.runId,
    attempt: 1,
    traceId,
  };
  world.spans.emit({
    ...base,
    t: "span.started",
    kind: "task",
    spanPath: `${traceId}/${node}#1`,
    parentSpanPath: traceId,
    name: node,
  });
  if (outcome !== undefined) {
    world.spans.emit({ ...base, t: "span.ended", kind: "task", spanPath: `${traceId}/${node}#1`, outcome });
  }
}

export function note(world: SeedWorld, run: RunRecord, level: "step" | "warn" | "error", message: string): void {
  world.notes.emitNote({
    workflow: WORKFLOW_ID,
    address: {
      runId: run.envelope.runId,
      attempt: run.envelope.attempt,
      traceId: run.envelope.traceId,
      spanPath: run.envelope.traceId,
    },
    level,
    message,
  });
}

export function claimOf(run: RunRecord): { workerId: string; claimGeneration: number } {
  if (!("workerId" in run.lifecycle)) {
    throw new Error(`run ${run.envelope.runId} holds no claim to authorize a terminal transition`);
  }
  return { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration };
}
