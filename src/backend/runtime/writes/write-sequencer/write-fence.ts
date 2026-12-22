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
import { RunCancellationRequestedError } from "../../execution/run-execution-outcome.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import type { WriteSequencerDependencies } from "./write-sequencer-ports.js";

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
  assertProbeFresh: () => void;
}>;

export function fenceWrite(deps: Pick<WriteSequencerDependencies, "authority" | "lifecycle">, input: FenceAttempt): WriteIntentRecord {
  const { context, intentRecord, attemptRecord, refenceExpectedVersion, keyDigest, assertProbeFresh } = input;
  const resolution = deps.authority.withAuthorityTransaction(({ writeIntents }) => {
    if (deps.lifecycle.stopBeforeWrite({ runId: context.run.envelope.runId, claim: context.claim })) return { state: "stop-requested" as const };
    const fence = { intent: intentRecord, attempt: attemptRecord, claim: context.claim };
    const result = refenceExpectedVersion === undefined
      ? writeIntents.fenceAttempt(fence)
      : writeIntents.refenceRetryable({ ...fence, expectedVersion: refenceExpectedVersion });
    if (result.state === "refused" && result.refusal.reason === "lost") {
      throw new RunLifecycleRefusedError(result, { cause: new WorkerControlRefusal("worker-execution-lost") });
    }
    assertProbeFresh();
    return result;
  });
  if (resolution.state === "stop-requested") throw new RunCancellationRequestedError("cancelled");
  if (resolution.state === "refused") throw new RunLifecycleRefusedError(resolution);
  if (resolution.state === "existing") throw new FenceLostRaceError(resolution.intent);
  if (resolution.state !== "fenced") {
    throw new Error(
      `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} reported ${resolution.state}; refusing to click`,
    );
  }
  return resolution.intent;
}
