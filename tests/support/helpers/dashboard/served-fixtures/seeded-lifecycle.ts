import { testRunService } from "../../../fixtures/run-lifecycle-fixtures.js";
import { browserSessionSpanPath, workerSpanPath } from "../../../../../src/backend/logs/span-emitter.js";
import { runClaim, type RunRecord } from "../../../../../src/models/run/record.js";
import { BrowserSessionIdSchema, BrowserSystemIdSchema, IsoInstantSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import { personLookupDescriptor } from "../../registered-workflows.js";
import { SEEDED_NOW, WORKFLOW_ID } from "./seeded-identity.js";
import { uuidOf, type SeedWorld, enqueueRun, startRunning, taskFacts, taskSpan, note, claimOf, reportWorker } from "./seeded-queue.js";
import { fenceAndParkWrite, terminalizeFailed, terminalizeDone } from "./seeded-outcomes.js";

export { uuidOf, type SeedWorld };

function workerSpans(world: SeedWorld): void {
  const workerSpan = workerSpanPath(
    WorkflowIdSchema.parse(WORKFLOW_ID),
    WorkerIdSchema.parse("person-lookup-worker-1"),
  );
  world.spans.emit({
    t: "span.started",
    kind: "worker",
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    workerId: "person-lookup-worker-1",
    spanPath: workerSpan,
    name: WORKFLOW_ID,
  });
  world.spans.emit({
    t: "span.started",
    kind: "browser",
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    workerId: "person-lookup-worker-1",
    spanPath: browserSessionSpanPath(
      WorkflowIdSchema.parse(WORKFLOW_ID),
      WorkerIdSchema.parse("person-lookup-worker-1"),
      BrowserSystemIdSchema.parse("ucpath"),
      BrowserSessionIdSchema.parse(uuidOf(950)),
    ),
    parentSpanPath: workerSpan,
    name: "browser-session:ucpath",
    system: "ucpath",
  });
}

function seedGate(world: SeedWorld): void {
  const gated = startRunning(world, { seed: 5, title: "EID 10101010" }, 3, "cross-verify");
  taskSpan(world, gated, "searching", "done");
  world.spans.emit({
    t: "gate.opened",
    ts: SEEDED_NOW,
    workflow: WORKFLOW_ID,
    runId: gated.envelope.runId,
    attempt: 1,
    traceId: gated.envelope.traceId,
    spanPath: `${gated.envelope.traceId}/cross-verify#1`,
    gate: "identity-review",
  });
  const gatedTransition = world.database.authority.runs.transition({
    runId: gated.envelope.runId, expectedVersion: gated.version, claim: claimOf(gated),
    lifecycle: { state: "parked-gate", gateId: "identity-review", resumeAt: "cross-verify", parkedAt: SEEDED_NOW },
    now: SEEDED_NOW,
  });
  if (gatedTransition.state !== "applied") throw new Error("fixture gate transition failed");
  reportWorker(world, claimOf(gated).workerId);
}

function seedParkedWrite(world: SeedWorld): void {
  const parked = startRunning(world, { seed: 6, title: "EID 10555121" }, 4, "cross-verify");
  taskSpan(world, parked, "searching", "done");
  fenceAndParkWrite(world, parked);
  const parkedTransition = world.database.authority.runs.transition({
    runId: parked.envelope.runId,
    expectedVersion: parked.version,
    claim: claimOf(parked),
    lifecycle: {
      state: "parked-write",
      writeIntentId: uuidOf(906),
      intentGeneration: 1,
      parkedAt: SEEDED_NOW,
      code: "unknown",
      message: "the UCPath write outcome could not be observed",
    },
    now: SEEDED_NOW,
  });
  if (parkedTransition.state !== "applied") throw new Error("parked-write transition was refused");
  reportWorker(world, claimOf(parked).workerId);
}

function seedCancellation(world: SeedWorld): void {
  const cancelled = startRunning(world, { seed: 7, title: "EID 10222333" }, 5, "searching");
  const lifecycle = testRunService(world.database, world.clock);
  const requested = lifecycle.transition({
    commandId: uuidOf(910),
    runId: cancelled.envelope.runId,
    expectedVersion: cancelled.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: SEEDED_NOW },
  });
  if (requested.state !== "applied") throw new Error("seed cancellation request was refused");
  const settled = lifecycle.terminalize({
    kind: "cancelled", commandId: uuidOf(911), runId: cancelled.envelope.runId,
    expectedVersion: requested.run.version, claim: claimOf(cancelled), endedAt: SEEDED_NOW,
  }, personLookupDescriptor);
  if (settled.state !== "applied") throw new Error("seed cancellation settlement was refused");
  reportWorker(world, claimOf(cancelled).workerId);
}

function seedQueue(world: SeedWorld): void {
  if (world.leaveQueueEmpty !== true) {
    enqueueRun(world, { seed: 30, title: "Onboarding packet — 3 people", shape: "operation" });
    const memberSeeds = [31, 32, 33];
    for (const memberSeed of memberSeeds) {
      enqueueRun(world, {
        seed: memberSeed,
        title: `Member ${String(memberSeed - 30)}`,
        shape: "operation-member",
        parentSeed: 30,
      });
    }
    enqueueRun(world, { seed: 1, title: "EID 10873698 — queued" });
  }
}

export function seed(world: SeedWorld): Record<string, string> {

  workerSpans(world);
  const failed = startRunning(world, { seed: 4, title: "EID 10873698" }, 1, "crm-dates");
  taskSpan(world, failed, "searching", "done");
  taskSpan(world, failed, "cross-verify", "done");
  taskSpan(world, failed, "crm-dates", "failed");
  note(world, failed, "step", "opened UCPath person search");
  note(world, failed, "step", "matched EID 10873698");
  note(world, failed, "error", "CRM returned an unavailable response");
  const failureId = uuidOf(904);
  terminalizeFailed(world, failed, failureId);
  reportWorker(world, claimOf(failed).workerId);

  const done = startRunning(world, { seed: 3, title: "Sampleworker, Casefixture" }, 2, "active-status");
  taskSpan(world, done, "searching", "done");
  taskSpan(world, done, "cross-verify", "done");
  taskSpan(world, done, "active-status", "done");
  terminalizeDone(world, done, uuidOf(903));
  reportWorker(world, claimOf(done).workerId);

  const running = startRunning(world, { seed: 2, title: "Morrow, Bea" }, 1, "searching");
  taskSpan(world, running, "searching");
  note(world, running, "step", "opened UCPath person search");
  note(world, running, "warn", "two candidates matched; narrowing by department");

  seedGate(world);
  seedParkedWrite(world);
  seedCancellation(world);
  seedQueue(world);

  return {
    queuedRun: uuidOf(1),
    runningRun: uuidOf(2),
    doneRun: uuidOf(3),
    failedRun: uuidOf(4),
    openGateRun: uuidOf(5),
    parkedRun: uuidOf(6),
    cancelledRun: uuidOf(7),
    groupRun: uuidOf(30),
    memberRun: uuidOf(31),
    failureId,
  };
}

const QUEUED_SEED = 1;
const RUNNING_SEED = 2;
const DONE_SEED = 3;
const DRIVE_POOL_INDEX = 6;

function seededRun(world: SeedWorld, seedNumber: number): RunRecord {
  const run = world.database.authority.runs.get(uuidOf(seedNumber));
  if (run === undefined) throw new Error(`seeded run ${uuidOf(seedNumber)} is absent`);
  return run;
}

export function startQueuedRun(world: SeedWorld): string {
  return startRunning(world, { seed: QUEUED_SEED, title: "EID 10873698 — queued", enqueued: true }, DRIVE_POOL_INDEX, "searching").envelope.runId;
}

export function finishRunningStep(world: SeedWorld): string {
  const run = seededRun(world, RUNNING_SEED);
  const { runId, attempt, traceId } = run.envelope;
  const claim = runClaim(run);
  if (claim === undefined) throw new Error("fixture task has no claim");
  world.database.authority.runStateFacts.step(runId, claim, { kind: "step-finished", attempt, execution: `${traceId}/searching#1`,
    at: IsoInstantSchema.parse(SEEDED_NOW), outcome: "done", notRunReason: null });
  world.spans.emit({
    t: "span.ended", kind: "task", ts: SEEDED_NOW, workflow: WORKFLOW_ID, runId: run.envelope.runId, attempt: 1, traceId,
    spanPath: `${traceId}/searching#1`, outcome: "done",
  });
  for (const node of ["matching", "reference-fields-matching"]) taskFacts(world, run, node, "skipped");
  for (const node of ["reference-fields-start", "search-identity", "reference-fields-search-identity"]) taskFacts(world, run, node, "done");
  return run.envelope.runId;
}

export function parkRunningRunAtGate(world: SeedWorld): string {
  const run = seededRun(world, RUNNING_SEED);
  world.spans.emit({
    t: "gate.opened", ts: SEEDED_NOW, workflow: WORKFLOW_ID, runId: run.envelope.runId, attempt: 1, traceId: run.envelope.traceId,
    spanPath: `${run.envelope.traceId}/cross-verify#1`, gate: "cross-verify",
  });
  const parked = world.database.authority.runs.transition({
    runId: run.envelope.runId, expectedVersion: run.version, claim: claimOf(run),
    lifecycle: { state: "parked-gate", gateId: "cross-verify", resumeAt: "cross-verify", parkedAt: SEEDED_NOW },
    now: SEEDED_NOW,
  });
  if (parked.state !== "applied") throw new Error(`the running run did not park at its gate: ${parked.state}`);
  reportWorker(world, claimOf(run).workerId);
  return run.envelope.runId;
}

export function addRunningNote(world: SeedWorld, message: string): string {
  const run = seededRun(world, RUNNING_SEED);
  note(world, run, "step", message);
  return run.envelope.runId;
}

export function seededDoneNotificationEvent(sibling = false): { kind: "verified-done"; runId: string; workflowId: string } {
  return { kind: "verified-done", runId: uuidOf(sibling ? RUNNING_SEED : DONE_SEED), workflowId: WORKFLOW_ID };
}
