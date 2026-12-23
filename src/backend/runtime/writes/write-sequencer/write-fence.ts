import { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import { EarlierWriteEvidenceSchema, type EarlierWriteEvidence } from "../../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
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
import { savedRecordSystem } from "../../../runs/decisions/decision-catalog.js";
import { refuseStoppedRun, RunLifecycleRefusedError } from "../../../runs/lifecycle/run-record-service.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { WorkerLogChannelError } from "../../../storage/events/log-mutations.js";
import { RunAbandonedError, RunCancellationRequestedError } from "../../execution/run-execution-outcome.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import type { TransactionRuntimeNode } from "../write-resolution-binding.js";
import type { createTransactionTaskSteps } from "./transaction-task-steps.js";
import { settleProvedAbsence, type ProvedAbsence, type WriteSequencerDependencies, type WriteSequencerRepositories } from "./write-sequencer-ports.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "./write-staging.js";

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

type SubjectWrite = Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown; system: string; key: string }>;
type OpenWriteRepositories = Readonly<{ writeIntents: Pick<WriteSequencerRepositories["writeIntents"], "listBySystem"> }>
  & Pick<WriteSequencerRepositories, "writeAttempts" | "runCheckpoints">;

function savedEffect(write: WriteIntentRecord): EarlierWriteEvidence["saved"] {
  if (write.status === "committed") return { proof: write.completionProof.value };
  return write.status === "observed-present" ? { proof: write.observedProof.value } : undefined;
}

function subjectNameMatches({ writeAttempts }: OpenWriteRepositories, { commitContract, commitInput }: SubjectWrite,
  earlier: WriteIntentRecord): boolean | undefined {
  const proof = "currentAttemptId" in earlier ? writeAttempts.get(earlier.currentAttemptId)?.bindingProof : undefined;
  const { subject } = commitContract;
  if (proof?.kind !== "subject-match" || subject.kind !== "person") return undefined;
  const name = readInputPath(commitInput, subject.expected.fromInput, commitContract.id);
  return proof.expected.bindingDigest === subjectBindingDigest(subject.expected.identity,
    normalizeSubjectIdentifier(subject.expected.identity, name, commitContract.id));
}

export function refuseOpenSubjectWrite(repositories: OpenWriteRepositories, write: SubjectWrite): void {
  const { commitContract, commitInput, system, key } = write;
  const policy = commitContract.writeSafety.idempotency.oneOpenWrite;
  if (policy === undefined) return;
  const recorded = repositories.writeIntents.listBySystem(system, "recorded").filter(other => other.taskId === commitContract.id);
  if (recorded.some(own => own.idempotencyKey === key && savedEffect(own) !== undefined)) return;
  const earlier = recorded.find(other => {
    if (other.idempotencyKey === key) return false;
    const storedInputs = !("runId" in other) ? []
      : repositories.runCheckpoints.listByRunAttempt(other.workflowId, other.itemId, other.runId, other.runAttempt)
        .filter(row => row.nodeId === policy.sourceNode).map(row => row.output.value);
    return z.boolean().parse(Reflect.apply(policy.blocks, undefined, [commitInput,
      EarlierWriteEvidenceSchema.parse({ idempotencyKey: other.idempotencyKey, storedInputs,
        subjectNameMatches: subjectNameMatches(repositories, write, other), saved: savedEffect(other) })]));
  });
  if (earlier === undefined) return;
  const [code, message] = savedEffect(earlier) === undefined
    ? ["EARLIER_SAVE_UNRESOLVED", "An earlier save for this person is not settled, so Relay will not submit another one."] as const
    : ["EARLIER_SAVE_NOT_REVIEWED", "An earlier save for this person was not in this run's review, so Relay will not submit another one."] as const;
  throw new TaskError(commitContract.id, code, message, { earlierWriteIntentId: earlier.writeIntentId });
}

export function refuseStoredAbsence({ node, commitContract }: Readonly<{ node: TransactionRuntimeNode; commitContract: AnyCommitTaskContract }>,
  durable: WriteIntentRecord | undefined): void {
  if (durable?.status !== "retryable") return;
  const policy = commitContract.writeSafety.idempotency.recoveryAbsence;
  if (policy.kind === "unprovable") throw new Error(policy.reason);
  if (node.onAbsence !== "stay-parked") return;
  const system = savedRecordSystem(commitContract.id);
  throw new Error(`An earlier save of this record in ${system} had an unclear result, so Relay will not submit it again. Check ${system}.`);
}

export class FenceLostRaceError extends Error {
  readonly existing: WriteIntentRecord;

  constructor(existing: WriteIntentRecord) {
    super(`write fence lost the permanent-key race to intent ${existing.writeIntentId}`);
    this.name = "FenceLostRaceError";
    this.existing = existing;
  }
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
  subjectWrite: SubjectWrite;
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
  const { context, intentRecord, attemptRecord, refenceExpectedVersion, keyDigest, absence, assertProbeFresh, subjectWrite } = input;
  const settleAbsence = () => { if (absence !== undefined) settleProvedAbsence(deps, context, absence); };
  const resolution = deps.authority.withAuthorityTransaction(repositories => {
    const { writeIntents } = repositories;
    if (deps.lifecycle.stopBeforeWrite({ runId: context.run.envelope.runId, claim: context.claim, beforeStop: settleAbsence })) return { state: "stop-requested" as const };
    refuseOpenSubjectWrite(repositories, subjectWrite);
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
