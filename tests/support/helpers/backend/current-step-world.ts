import { buildRunDetail } from "../../../../src/backend/runs/queries/run-detail.js";
import type { DelegationWaitState } from "../../../../src/models/run/summary.js";
import type { SpanOutcomeWire } from "../../../../src/models/events/span-wire.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { IdentityApprovalResultSchema } from "../../../../src/rules/separations/index.js";
import { HASH_A } from "../../fixtures/phase1c-contract-fixtures.js";
import { separationsDescriptor } from "../registered-workflows.js";
import { claimEventOf, taskEventsOf, traceOf, uuidOf, type DashboardWorld } from "./dashboard-harness.js";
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

function recordReview(world: DashboardWorld, gate: string, attempt: number, record: ReviewRecord): void {
  const at = () => world.clock.now().toISOString();
  const span = { workflow: separationsDescriptor.id, runId: uuidOf(1), attempt, traceId: traceOf(1), spanPath: traceOf(1), gate };
  world.writer.emit({ ...span, t: "gate.opened", ts: at() });
  if (record === "review-open") return;
  world.clock.advanceWall(1_000);
  world.authority.putGateResult({ runId: uuidOf(1), gateId: gate, nodeId: gate, commandId: uuidOf(77), expectedVersion: 2,
    resolvedBy: "local-operator", resolvedAt: at(), checkpointFingerprint: HASH_A,
    result: { schemaHash: deriveSchemaHash(IdentityApprovalResultSchema, "output"), value: { decision: "approved", evidenceDigest: HASH_A } } });
  if (record === "review-answered") world.writer.emit({ ...span, t: "gate.resolved", ts: at(), resolutionKey: "resolved", resultHash: HASH_A });
}

function recordVisits(world: DashboardWorld, visits: readonly Visit[], attempt: number): void {
  for (const [node, outcome] of visits) {
    world.clock.advanceWall(1_000);
    if (outcome === "review-open" || outcome === "review-answered" || outcome === "review-answer-event-lost") recordReview(world, node, attempt, outcome);
    else taskEventsOf(world, 1, node, outcome);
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
  const { id: workflow } = separationsDescriptor, runId = uuidOf(1);
  queuedEventOf(seeded, { seed: 1, workflow, descriptor: separationsDescriptor });
  claimEventOf(seeded, 1);
  if (wait !== undefined) Object.assign(seeded.authority, { delegationWait: () => wait });
  const lifecycle = wait !== undefined ? { state: "queued" }
    : { state: "running", ...CLAIM, ...(currentNodeId === undefined ? {} : { currentNodeId }) };
  const recordOf = (attempt: number) => runRecordOf({ seed: 1, workflow, descriptor: separationsDescriptor, lifecycle, attempt, claimGeneration: 1, version: 2 });
  if (firstAttempt !== undefined) {
    seeded.authority.put(recordOf(1));
    recordVisits(seeded, firstAttempt, 1);
  }
  const attempt = firstAttempt === undefined ? 1 : 2;
  const record = recordOf(attempt);
  seeded.authority.put(cancelRequested === undefined ? record : { ...record, cancelRequested });
  recordVisits(seeded, visits, attempt);
  const last = lastLifecycle(run, seeded.clock.now().toISOString());
  if (last !== undefined) {
    seeded.authority.put(runRecordOf({ seed: 1, workflow, descriptor: separationsDescriptor, attempt, claimGeneration: 1, version: 3, lifecycle: last }));
  }
  const detail = buildRunDetail({ runReader: seeded.runReader, stateRoot: seeded.stateRoot, timeline: seeded.timeline,
    projection: seeded.projection, authority: seeded.authority, descriptors }, runId);
  return { detail, row: seeded.projection.queueSurface(runId) };
}

export function createCurrentStepWorld() {
  const projection = createLogFoldedProjectionWorld();
  return { serve: (run: CurrentStepRun) => seedRun(projection, run), cleanup: projection.cleanup };
}
