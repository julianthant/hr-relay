import { currentBuildId } from "../../../../src/backend/runtime/build-id.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { localDatePart } from "../../../../src/rules/time/clock.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { RunLifecycleSchema, RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { SpanEventWireSchema, type RunQueuedWire, type SpanOutcomeWire } from "../../../../src/models/events/span-wire.js";
import { CONFIG_SNAPSHOT, HASH_A, HASH_B } from "../../fixtures/phase1c-contract-fixtures.js";

import type { DashboardWorld } from "./dashboard-harness.js";
import type { AuthorityFake } from "./dashboard-authority.js";
export const DAY = "2026-08-03";
export const AT = new Date("2026-08-03T10:00:00.000-07:00");
export const APP_VERSION = "0.1.0";
export const DESCRIPTOR_SET_HASH = FingerprintSchema.parse("d".repeat(64));

const DAY_MS = 24 * 60 * 60 * 1000;

export function dayOffsetOf(offset: number): string {
  return localDatePart(new Date(AT.getTime() + offset * DAY_MS));
}

export function atDayOffset(world: DashboardWorld, offset: number): void {
  world.clock.setWall(new Date(AT.getTime() + offset * DAY_MS));
}

export function instantOffsetOf(offset: number, elapsedMs = 0): string {
  return new Date(AT.getTime() + offset * DAY_MS + elapsedMs).toISOString();
}

export function uuidOf(seed: number): string {
  const tail = String(seed).padStart(4, "0");
  return `${tail.repeat(2)}-${tail}-4${tail.slice(1)}-8${tail.slice(1)}-${tail.repeat(3)}`;
}

export function traceOf(seed: number): string {
  return `pl-10000${String(seed % 10)}-${uuidOf(seed).slice(0, 4)}`;
}

export interface SeedRunInput {
  readonly runInput?: RunRecord["input"];
  readonly descriptor?: Pick<AnyWorkflowDescriptor, "version" | "contractFingerprint">;
  readonly seed: number;
  readonly attempt?: number;
  readonly workflow?: string;
  readonly shape?: "single" | "preview" | "operation" | "operation-member";
  readonly parentSeed?: number;
  readonly title?: string;
  readonly lifecycle?: unknown;
  readonly version?: number;
  readonly claimGeneration?: number;
  readonly enqueuedAt?: string;

  readonly injected?: unknown;

  readonly dryRun?: boolean;
  readonly displayName?: string;

  readonly priority?: "interactive" | "bulk";
  readonly runNumber?: number;

  readonly sessionId?: string;
}

function seedEnvelope(input: SeedRunInput, enqueuedAt: string) {
  return {
    runId: uuidOf(input.seed),
    workflow: input.workflow ?? "person-lookup",
    itemId: uuidOf(input.seed + 5000),
    traceId: traceOf(input.seed),
    descriptorVersion: input.descriptor?.version ?? 1,
    contractFingerprint: input.descriptor?.contractFingerprint ?? HASH_A, buildId: currentBuildId(),
    resolvedInstance: { ucpath: "prod" },
    configFingerprint: CONFIG_SNAPSHOT.fingerprint,
    configSnapshotId: CONFIG_SNAPSHOT.configSnapshotId,
    ...(input.parentSeed === undefined ? {} : {
      parent: {
        runId: uuidOf(input.parentSeed),
        tracePrefix: traceOf(input.parentSeed),
        edgeId: "members",
      },
    }),
    shape: input.shape ?? "single",
    priority: input.priority ?? "interactive",
    dryRun: input.dryRun ?? false,
    ...(input.injected === undefined ? {} : { injected: input.injected }),
    attempt: input.attempt ?? 1,
    enqueuedAt,
  };
}

function seedSettlement(input: SeedRunInput, lifecycle: RunRecord["lifecycle"]) {
  const settled = lifecycle.state === "terminal" && (lifecycle.outcome === "done" || lifecycle.outcome === "failed");
  const version = settled ? Math.max(2, input.version ?? 1) : input.version ?? 1;
  const claimGeneration = settled ? Math.max(1, input.claimGeneration ?? 0) : input.claimGeneration ?? 0;
  const completion = settled && lifecycle.state === "terminal" ? {
    schemaVersion: 1, kind: lifecycle.outcome, expectedVersion: version - 1,
    claim: {workerId: "dashboard-fixture-worker", claimGeneration}, authorizedAt: lifecycle.endedAt,
    ...(lifecycle.outcome === "done" ? {resultDigest: HASH_A} : lifecycle.outcome === "failed" ? {failureId: lifecycle.failureId} : {}),
  } : undefined;
  return { version, claimGeneration, completion };
}

export function runRecordOf(input: SeedRunInput): RunRecord {
  const enqueuedAt = input.enqueuedAt ?? AT.toISOString();
  const lifecycle = RunLifecycleSchema.parse(input.lifecycle ?? {state: "queued"});
  const { version, claimGeneration, completion } = seedSettlement(input, lifecycle);
  return RunRecordSchema.parse({
    envelope: seedEnvelope(input, enqueuedAt),
    input: input.runInput ?? { raw: { emplId: "10873698" }, ingressSchemaHash: HASH_A,
      parsed: { schemaHash: HASH_B, protectedBindings: [],
        value: { mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false } } },
    lifecycle,
    claimGeneration,
    ...(completion === undefined ? {} : {completion}),
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
    ...(input.runNumber === undefined ? {} : { runNumber: input.runNumber }),
    ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
    version,
    createdAt: enqueuedAt,
    updatedAt: completion?.authorizedAt ?? enqueuedAt,
  });
}

export function queuedEventOf(world: DashboardWorld, input: SeedRunInput): RunQueuedWire {
  const record = runRecordOf({ ...input, enqueuedAt: input.enqueuedAt ?? world.clock.now().toISOString() });
  world.authority.put(record);
  const event = {
    t: "run.queued",
    kind: "run",
    ts: world.clock.now().toISOString(),
    workflow: record.envelope.workflow,
    runId: record.envelope.runId,
    attempt: 1,
    traceId: record.envelope.traceId,
    spanPath: record.envelope.traceId,
    itemId: record.envelope.itemId,
    ...(record.envelope.parent === undefined ? {} : { parentRunId: record.envelope.parent.runId }),
    shape: record.envelope.shape,
    priority: record.envelope.priority,
    dryRun: record.envelope.dryRun,
    actorId: "local-operator",
    title: input.title ?? `EID 10873698 #${String(input.seed)}`,
    descriptorVersion: record.envelope.descriptorVersion,
    contractFingerprint: record.envelope.contractFingerprint,
    resolvedInstance: { ucpath: "prod" },
    configFingerprint: record.envelope.configFingerprint,
    configSnapshotId: record.envelope.configSnapshotId,
  } as const;
  world.writer.emit(event);
  const parsed = SpanEventWireSchema.parse({ ...event, pid: 4242 });
  if(parsed.t!=="run.queued")throw new Error("fixture queued event kind changed");
  return parsed;
}

export function taskEventsOf(
  world: DashboardWorld,
  seed: number,
  node: string,
  result?: SpanOutcomeWire | { outcome: "skipped"; notRunReason: "condition-false" | "branch-not-selected" | "operator-asserted" | "step-omitted" },
): void {
  const outcome = typeof result === "object" ? result.outcome : result;
  const notRunReason = typeof result === "object" ? result.notRunReason : undefined;
  const owner = world.authority.getRun(uuidOf(seed));
  if (owner === undefined) throw new Error("fixture-task-run-owner-missing");
  const base = {
    ts: world.clock.now().toISOString(),
    workflow: owner.envelope.workflow,
    runId: owner.envelope.runId,
    attempt: owner.envelope.attempt,
    traceId: owner.envelope.traceId,
  };
  world.writer.emit({ ...base, t: "span.started", kind: "task", spanPath: `${owner.envelope.traceId}/${node}#${String(owner.envelope.attempt)}`, parentSpanPath: owner.envelope.traceId, name: node });
  if (outcome !== undefined) {
    world.writer.emit({
      ...base, t: "span.ended", kind: "task", spanPath: `${owner.envelope.traceId}/${node}#${String(owner.envelope.attempt)}`, outcome,
      ...(notRunReason === undefined ? {} : { notRunReason }),
    });
  }
}

export function runEndedEventOf(
  world: DashboardWorld,
  seed: number,
  outcome: "done" | "failed" | "cancelled" | "discarded" | "interrupted" | "superseded",
  input?: Readonly<{ workflow?: string; failureId?: string }>,
): void {
  world.writer.emit({
    t: "span.ended",
    kind: "run",
    ts: world.clock.now().toISOString(),
    workflow: input?.workflow ?? "person-lookup",
    runId: uuidOf(seed),
    attempt: 1,
    traceId: traceOf(seed),
    spanPath: traceOf(seed),
    outcome,
    ...(input?.failureId === undefined ? {} : { failureId: input.failureId }),
  });
}

export function claimEventOf(world: DashboardWorld, seed: number, workerId = "person-lookup-worker-1"): void {
  const run = world.authority.getRun(uuidOf(seed));
  if (run === undefined) throw new Error("claim fixture run is missing");
  world.writer.emit({
    t: "run.claimed",
    ts: world.clock.now().toISOString(),
    workflow: run.envelope.workflow,
    runId: run.envelope.runId,
    attempt: run.envelope.attempt,
    traceId: run.envelope.traceId,
    spanPath: run.envelope.traceId,
    workerId,
  });
}

export function claimRunOf(world: DashboardWorld, seed: number, workerId = "person-lookup-worker-1"): void {
  const run = world.authority.getRun(uuidOf(seed));
  if (run?.lifecycle.state !== "queued") throw new Error("claim fixture run is not queued");
  const at = world.clock.now().toISOString();
  world.authority.put(RunRecordSchema.parse({ ...run, lifecycle: { state: "running", workerId, claimedAt: at, heartbeatAt: at },
    claimGeneration: run.claimGeneration + 1, version: run.version + 1, updatedAt: at }));
  claimEventOf(world, seed, workerId);
}

export function declareProjectionWorker(authority: AuthorityFake, workerId: string, ordinal: number): void {
  authority.putWorkerSlot({ workerId, workflow: "person-lookup", ordinal, poolIndex: ordinal, paused: false,
    retiredAt: null, createdAt: instantOffsetOf(0), updatedAt: instantOffsetOf(0) });
}
