import type { RunRecord } from "../../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import {
  IsoInstantSchema,
  LeaseIdSchema,
  WriteAttemptIdSchema,
  WriteIntentIdSchema,
  type BrowserSystemId,
  type Fingerprint,
  type IsoInstant,
  type TaskId,
  type TraceId,
} from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import {
  WriteAttemptRecordSchema,
  WriteIntentRecordSchema,
  type WriteBindingProof,
  type WriteIntentRecord,
} from "../../../../rules/write-safety/write-safety.js";
import { ExecutorSpanEventSchema } from "../../../logs/span-emitter.js";
import { refuseStoppedRun, RunLifecycleRefusedError } from "../../../runs/lifecycle/run-record-service.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { WorkerLogChannelError } from "../../../storage/events/log-mutations.js";
import { RunAbandonedError, RunCancellationRequestedError } from "../../execution/run-execution-outcome.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import type { WriteSequencerDependencies, WriteSequencerRepositories } from "./write-sequencer-ports.js";

export type ProvedAbsence = Readonly<{
  intent: Extract<WriteIntentRecord, { status: "parked" }>;
  settlement: Readonly<Record<string, unknown>>;
  resolution: Readonly<Record<string, unknown>>;
}>;

type FenceDeps = Pick<WriteSequencerDependencies, "authority" | "clock" | "ids">;
type StepSpanPath = ReturnType<typeof createTransactionTaskSteps>["transactionTaskSpanPath"];

type FencePreparation = Readonly<{
  context: WriteSequencerContext;
  envelope: RunRecord["envelope"];
  trace: TraceId;
  leaseId: string;
  bindingProof: WriteBindingProof;
  bindingProofDigest: Fingerprint;
  system: BrowserSystemId;
  key: string;
  keyDigest: string;
  occurrence: Extract<WriteIntentRecord, { status: "attempting" }>["occurrence"];
  generation: number;
  refenceExpectedVersion: number | undefined;
  durable: WriteIntentRecord | undefined;
}>;

export class FenceLostRaceError extends Error {
  readonly existing: WriteIntentRecord;

  constructor(existing: WriteIntentRecord) {
    super(`write fence lost the permanent-key race to intent ${existing.writeIntentId}`);
    this.name = "FenceLostRaceError";
    this.existing = existing;
  }
}

export function settleProvedAbsence(deps: Pick<FenceDeps, "authority">, context: WriteSequencerContext, absence: ProvedAbsence): void {
  const { intent, settlement, resolution } = absence;
  const run = deps.authority.authority.runs.get(context.run.envelope.runId);
  if (run === undefined) throw new Error("parked-write-absence-run-missing");
  const settled = deps.authority.writes.settleResolvedParkedAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
    expectedIntentVersion: intent.version, observedRunVersion: run.version, claim: context.claim, settlement, resolution });
  if (settled.status !== "retryable") throw new Error("parked-write-absence-settlement-required");
}

export function saveNotStarted(taskId: TaskId, error: unknown): unknown {
  if (error instanceof RunAbandonedError || error instanceof RunLifecycleRefusedError || error instanceof WorkerLogChannelError) return error;
  return new TaskError(taskId, "WRITE_NOT_STARTED", ERROR_CATALOG.WRITE_NOT_STARTED.text, { cause: error });
}

export function refuseRequestedCancellation(deps: Pick<FenceDeps, "authority">, context: WriteSequencerContext): void {
  refuseStoppedRun(deps.authority.authority.runs.get(context.run.envelope.runId));
}

function fenceEvent(input: FencePreparation, fencedAt: IsoInstant, stepSpanPath: StepSpanPath) {
  const { context, envelope, trace } = input;
  const node = context.node;
  const commitContract = node.commit.uses;
  return ExecutorSpanEventSchema.parse({
    t: "transaction.fenced",
    ts: fencedAt,
    workflow: context.descriptor.id,
    runId: envelope.runId,
    attempt: envelope.attempt,
    traceId: trace,
    spanPath: stepSpanPath(context, "commit"),
    parentSpanPath: trace,
    node: String(node.id),
    taskId: commitContract.id,
  });
}

function fenceRecords(deps: Pick<FenceDeps, "ids">, input: FencePreparation, fencedAt: IsoInstant) {
  const { context, envelope, leaseId, bindingProof, bindingProofDigest, system, key,
    keyDigest, occurrence, generation, refenceExpectedVersion, durable } = input;
  const commitContract = context.node.commit.uses;
  const attemptId = WriteAttemptIdSchema.parse(deps.ids.uuid());
  const intentId = refenceExpectedVersion === undefined
    ? WriteIntentIdSchema.parse(deps.ids.uuid())
    : WriteIntentIdSchema.parse(durable === undefined ? deps.ids.uuid() : durable.writeIntentId);
  const intentRecord = WriteIntentRecordSchema.parse({
    writeIntentId: intentId,
    ...(occurrence === undefined ? {} : { occurrence }),
    workflowId: context.descriptor.id,
    itemId: envelope.itemId,
    taskId: commitContract.id,
    system,
    idempotencyKey: key,
    idempotencyKeyDigest: keyDigest,
    currentAttemptId: attemptId,
    generation,
    runId: envelope.runId,
    runAttempt: envelope.attempt,
    bindingProof,
    bindingProofDigest,
    fencedAt,
    version: refenceExpectedVersion === undefined ? 1 : refenceExpectedVersion + 1,
    createdAt: durable === undefined ? fencedAt : durable.createdAt,
    updatedAt: fencedAt,
    status: "attempting",
  });
  const attemptRecord = WriteAttemptRecordSchema.parse({
    writeAttemptId: attemptId,
    writeIntentId: intentId,
    generation,
    runId: envelope.runId,
    runAttempt: envelope.attempt,
    leaseId: LeaseIdSchema.parse(leaseId),
    bindingProof,
    bindingProofDigest,
    fencedAt,
    outcome: { state: "attempting" },
    recordedAt: fencedAt,
  });
  return { intentRecord, attemptRecord };
}

export function prepareWriteFence(deps: FenceDeps, input: FencePreparation, stepSpanPath: StepSpanPath) {
  const fencedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
  const deferredFenceEvent = fenceEvent(input, fencedAt, stepSpanPath);
  const records = fenceRecords(deps, input, fencedAt);
  return { deferredFenceEvent, ...records };
}

type FenceAttempt = ReturnType<typeof fenceRecords> & Readonly<{
  context: WriteSequencerContext;
  refenceExpectedVersion: number | undefined;
  keyDigest: string;
  absence: ProvedAbsence | undefined;
  assertProbeFresh: () => void;
}>;

function unfencedWrite(context: WriteSequencerContext, keyDigest: string,
  result: Exclude<ReturnType<WriteSequencerRepositories["writeIntents"]["fenceAttempt"]>, { state: "fenced" }>): Error {
  if (result.state === "refused") return new RunLifecycleRefusedError(result);
  if (result.state === "existing") return new FenceLostRaceError(result.intent);
  return new Error(
    `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} reported ${result.state}; refusing to click`,
  );
}

export function fenceWrite(deps: Pick<WriteSequencerDependencies, "authority" | "lifecycle">, input: FenceAttempt): WriteIntentRecord {
  const { context, intentRecord, attemptRecord, refenceExpectedVersion, keyDigest, absence, assertProbeFresh } = input;
  const settleAbsence = () => { if (absence !== undefined) settleProvedAbsence(deps, context, absence); };
  const resolution = deps.authority.withAuthorityTransaction(({ writeIntents }) => {
    if (deps.lifecycle.stopBeforeWrite({ runId: context.run.envelope.runId, claim: context.claim, beforeStop: settleAbsence })) return { state: "stop-requested" as const };
    settleAbsence();
    const fence = { intent: intentRecord, attempt: attemptRecord, claim: context.claim };
    const result = refenceExpectedVersion === undefined
      ? writeIntents.fenceAttempt(fence)
      : writeIntents.refenceRetryable({ ...fence, expectedVersion: refenceExpectedVersion });
    if (result.state === "refused" && result.refusal.reason === "lost") {
      throw new RunLifecycleRefusedError(result, { cause: new WorkerControlRefusal("worker-execution-lost") });
    }
    if (result.state !== "fenced") throw unfencedWrite(context, keyDigest, result);
    assertProbeFresh();
    return result;
  });
  if (resolution.state === "stop-requested") throw new RunCancellationRequestedError("cancelled");
  return resolution.intent;
}
