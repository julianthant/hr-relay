import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import type { DelegationWaitState } from "../../../../src/models/run/summary.js";
import type { SpanOutcomeWire } from "../../../../src/models/events/span-wire.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { ItemIdSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { IdentityApprovalResultSchema } from "../../../../src/rules/separations/index.js";
import { HASH_A } from "../../fixtures/phase1c-contract-fixtures.js";
import { separationsDescriptor } from "../registered-workflows.js";
import { claimEventOf, taskEventsOf, uuidOf, type DashboardWorld } from "./dashboard-harness.js";
import { createLogFoldedProjectionWorld } from "./log-folded-world.js";

type ReviewRecord = "review-open" | "review-answered" | "review-answer-event-lost";
type Visit = readonly [node: string, outcome?: SpanOutcomeWire | ReviewRecord];

export type CurrentStepRun = Readonly<{
  visits: readonly Visit[];
  firstAttempt?: readonly Visit[];
  currentNodeId?: string;
  wait?: DelegationWaitState;
  cancelRequested?: true;
  parkedAt?: string;
  ended?: "done" | "cancelled";
}>;

type ProjectionWorld = ReturnType<typeof createLogFoldedProjectionWorld>;

function recordReview(world: DashboardWorld, gate: string, seed: number, record: ReviewRecord): void {
  const at = () => world.clock.now().toISOString();
  const owner = world.authority.getRun(uuidOf(seed));
  if (owner === undefined) throw new Error("current-step-review-owner-missing");
  const { workflow, runId, attempt, traceId } = owner.envelope;
  const span = { workflow, runId, attempt, traceId, spanPath: traceId, gate };
  world.writer.emit({ ...span, t: "gate.opened", ts: at() });
  if (record === "review-open") return;
  world.clock.advanceWall(1_000);
  world.authority.putGateResult({ runId, gateId: gate, nodeId: gate, commandId: uuidOf(77), expectedVersion: 2,
    resolvedBy: "local-operator", resolvedAt: at(), checkpointFingerprint: HASH_A,
    result: { schemaHash: deriveSchemaHash(IdentityApprovalResultSchema, "output"), value: { decision: "approved", evidenceDigest: HASH_A } } });
  if (record === "review-answered") world.writer.emit({ ...span, t: "gate.resolved", ts: at(), resolutionKey: "resolved", resultHash: HASH_A });
}

function recordVisits(world: DashboardWorld, visits: readonly Visit[], seed: number): void {
  for (const [node, outcome] of visits) {
    world.clock.advanceWall(1_000);
    if (outcome === "review-open" || outcome === "review-answered" || outcome === "review-answer-event-lost") recordReview(world, node, seed, outcome);
    else taskEventsOf(world, seed, node, outcome);
  }
}

function lastLifecycle({ parkedAt, ended }: CurrentStepRun, at: string) {
  if (ended !== undefined) return { state: "terminal", outcome: ended, endedAt: at };
  return parkedAt === undefined ? undefined : { state: "parked-gate", gateId: parkedAt, parkedAt: at, resumeAt: parkedAt };
}

async function seedRun({ world, queuedEventOf, runRecordOf, CLAIM }: ProjectionWorld, run: CurrentStepRun) {
  const { visits, firstAttempt, currentNodeId, wait, cancelRequested } = run;
  const descriptors = { resolve: () => separationsDescriptor };
  const seeded: DashboardWorld = await world({ descriptors });
  const { id: workflow } = separationsDescriptor;
  const queued = queuedEventOf(seeded, { seed: 1, workflow, descriptor: separationsDescriptor });
  if (wait !== undefined) Object.assign(seeded.authority, { delegationWait: () => wait });
  if (firstAttempt !== undefined) {
    seeded.clock.setWall(new Date(CLAIM.claimedAt));
    seeded.authority.put(runRecordOf({ seed: 1, workflow, descriptor: separationsDescriptor,
      lifecycle: { state: "running", ...CLAIM }, claimGeneration: 1, version: 2 }));
    claimEventOf(seeded, 1);
    recordVisits(seeded, firstAttempt, 1);
    const endedAt = seeded.clock.now().toISOString();
    const failureId = uuidOf(9001);
    seeded.writer.emit({ workflow, runId: queued.runId, traceId: queued.traceId, spanPath: queued.spanPath,
      attempt: 1, t: "span.ended", kind: "run", ts: endedAt, outcome: "failed", failureId });
    seeded.authority.put(runRecordOf({ seed: 1, workflow, descriptor: separationsDescriptor,
      lifecycle: { state: "terminal", outcome: "failed", endedAt, failureId }, claimGeneration: 1, version: 3 }));
    seeded.clock.advanceWall(1_000);
  }
  const claim = firstAttempt === undefined ? CLAIM
    : { ...CLAIM, claimedAt: seeded.clock.now().toISOString(), heartbeatAt: seeded.clock.now().toISOString() };
  const lifecycle = wait !== undefined ? { state: "queued" }
    : { state: "running", ...claim, ...(currentNodeId === undefined ? {} : { currentNodeId }) };
  const seed = firstAttempt === undefined ? 1 : 2;
  const attempt = seed;
  const base = runRecordOf({ seed, workflow, descriptor: separationsDescriptor, lifecycle, attempt, claimGeneration: 1, version: 2,
    enqueuedAt: firstAttempt === undefined ? queued.ts : seeded.clock.now().toISOString() });
  const record = { ...base, envelope: { ...base.envelope, itemId: ItemIdSchema.parse(queued.itemId),
    ...(firstAttempt === undefined ? {} : { retryOf: RunIdSchema.parse(queued.runId) }) } };
  seeded.authority.put(cancelRequested === undefined ? record : { ...record, cancelRequested });
  const { runId, traceId } = record.envelope;
  if (firstAttempt !== undefined) {
    seeded.writer.emit({ ...queued, ts: record.envelope.enqueuedAt, runId, traceId, spanPath: traceId, attempt, retryOf: queued.runId });
  }
  claimEventOf(seeded, seed);
  recordVisits(seeded, visits, seed);
  const last = lastLifecycle(run, seeded.clock.now().toISOString());
  if (last !== undefined) {
    const terminal = runRecordOf({ seed, workflow, descriptor: separationsDescriptor, attempt, claimGeneration: 1, version: 3,
      enqueuedAt: record.envelope.enqueuedAt, lifecycle: last });
    seeded.authority.put({ ...terminal, envelope: record.envelope });
  }
  const detail = buildRunDetail({ runReader: seeded.runReader, stateRoot: seeded.stateRoot, timeline: seeded.timeline,
    projection: seeded.projection, authority: seeded.authority, descriptors }, runId);
  return { detail, row: seeded.projection.queueSurface(runId) };
}

export function createCurrentStepWorld() {
  const projection = createLogFoldedProjectionWorld();
  return { serve: (run: CurrentStepRun) => seedRun(projection, run), cleanup: projection.cleanup };
}
