import { flushSettlementDiagnostics } from "../execution/settlement-diagnostics.js";
import { readRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import { containsDryRunSample, DryRunSampleSchema } from "../../../models/workflow/dry-run.js";
import { acceptsRecheckTransactionId, isFreshParkedWriteAbsence } from "../../../rules/write-safety/parked-resolution.js";
import { UcpathTerminationTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import { sanitizeDebugText } from "../../../rules/redaction/redaction.js";
import { reconstructConfirmedOperation } from "../../../models/events/confirmed-operation.js";
import { retainedRunProtectedBindings, hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";
import { valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { isFreshOccurrenceProof } from "../gates/repeat-proof.js";
import { transactionCheckpointProvenance } from "../../runs/provenance/task-provenance.js";
import { decideDurableIntent } from "../policies/durable-intent.js";
import { runMandatorySavedVerification, completeProtectedWrite } from "./mandatory-saved-verification.js";

import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import type { AnyTask, BrowserDriver, TaskLogger } from "../../../workflow-kit/task.js";
import type { TaskStoreRegistry } from "../../../workflow-kit/task-registry.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { Clock } from "../../../rules/time/clock.js";
import type {
  AnyCommitTaskContract,
  AnyPrepareTaskContract,
  SubjectBindingSpec,
} from "../../../models/task/task-contract.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import {
  ActorIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  LeaseIdSchema,
  NodeIdSchema,
  PageStateIdSchema,
  TraceIdSchema,
  WriteAttemptIdSchema,
  WriteBindingProofIdSchema,
  WriteIntentIdSchema,
} from "../../../rules/identity/ids.js";
import type { ActorId, BrowserSystemId, Fingerprint, TaskId } from "../../../rules/identity/ids.js";
import { runClaim, RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { RepeatOccurrenceSchema, repeatOccurrenceKey, repeatEvidenceDigest, repeatProofDigest } from "../../../models/run/rerun.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import {
  DataPointSchema,
  RecordedDataPointSchema,
} from "../../../rules/workflow/task-provenance.js";
import type { DataPoint, RecordedDataPoint } from "../../../rules/workflow/task-provenance.js";
import { assertMintedMutationCapability, mintMutationCapability } from "../../../workflow-kit/mutation-capability.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { currentBuildId } from "../build-id.js";
import {
  RunCheckpointRecordSchema,
  type RunCheckpointRecord,
} from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import {
  deriveIdempotencyKeyDigest,
  deriveWriteAuthorityReason,
  deriveWriteBindingProofDigest,
  IdempotencyKeySchema,
  probeVerdictSchema,
  SubjectEvidenceSchema,
  SubjectProofSchema,
  TransactionOutcomeSchema,
  UnscopedBindingProofSchema,
  WriteAttemptRecordSchema,
  WriteBindingProofSchema,
  WriteIntentRecordSchema,
  ParkedWriteResolutionBindingSchema,
  WriteSafetyAuthorityError,
  type WriteAuthorityReason,
  type WriteAuthorityReasonCode,
  type TransactionOutcome,
  type WriteBindingProof,
  type WriteIntentRecord,
} from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import {
  SequencedWriteCommitInputSchema,
  AtomicWriteCommitReportSchema,
  type AtomicWriteCommitReport,
  type SequencedWriteCommitStep,
  type WriteIntentParkCode,
} from "../../storage/sqlite/write-commit-contracts.js";
import type { SessionNeed } from "../../../models/sessions/session.js";
import type { MonotonicDeadlineScheduler } from "../scheduling/deadline-scheduler.js";
import type { ExecutorSpanEvent, SpanEmitter } from "../../logs/span-emitter.js";
import { ExecutorSpanEventSchema } from "../../logs/span-emitter.js";
import { redactObservedDataPoints } from "../../logs/observed-data.js";
import { requestedParkedWriteRecheck, WriteParkedError } from "../execution/run-execution-write.js";
import type { WriteSequencer, WriteSequencerContext } from "../execution/run-execution-write.js";

/* ── the mutation capability — this module is the SOLE minting point ──────── */


export { assertMintedMutationCapability as assertSequencerMintedMutationCapability };

/* ── typed failure surfaces ──────────────────────────────────────────────── */


export { WriteParkedError };

function authorityExceptionDetail(error: unknown): string {
  const lines: string[] = [];
  const append = (value: unknown, role: string, depth: number): void => {
    if (depth > 8) {
      lines.push(`${role}:depth-limit`);
      return;
    }
    if (value instanceof AggregateError) {
      lines.push(`${role}:${value.name}:${value.message}`);
      value.errors.forEach((entry, index) => append(entry, `${role}.errors[${String(index)}]`, depth + 1));
      if (value.cause !== undefined) append(value.cause, `${role}.cause`, depth + 1);
      return;
    }
    if (value instanceof Error) {
      lines.push(`${role}:${value.name}:${value.message}`);
      if (value.cause !== undefined) append(value.cause, `${role}.cause`, depth + 1);
      return;
    }
    lines.push(`${role}:non-error:${String(value)}`);
  };
  append(error, "primary", 0);
  return lines.join("\n");
}

function authorityReason(
  run: RunRecord,
  code: WriteAuthorityReasonCode,
  kind: WriteAuthorityReason["evidence"]["kind"],
  evidence: unknown,
): WriteAuthorityReason {
  const detail = kind === "exception"
    ? authorityExceptionDetail(evidence)
    : canonicalJsonStringify(evidence);
  const bindings = retainedRunProtectedBindings(run);
  const safeDetail = bindings.length === 0 ? detail : canonicalJsonStringify({ protectedBindings: bindings,
    evidence: kind === "exception" || kind === "session" ? "protected detail withheld" : valueFreeProtectedData(evidence, bindings) });
  return deriveWriteAuthorityReason(code, kind, safeDetail);
}

/** The probe→fence budget elapsed: the staged page is discarded, nothing clicked. */
export class StagedPageDiscardedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StagedPageDiscardedError";
  }
}

/** Internal: the fence CAS lost — carries the winner for existing-branch routing. */
class FenceLostRaceError extends Error {
  readonly existing: WriteIntentRecord;

  constructor(existing: WriteIntentRecord) {
    super(`write fence lost the permanent-key race to intent ${existing.writeIntentId}`);
    this.name = "FenceLostRaceError";
    this.existing = existing;
  }
}

/** Internal: a post-fence failure that must durably park before resurfacing. */
class PostFenceWriteFailure extends Error {
  readonly writeIntentId: string;
  readonly generation: number;
  readonly intentVersion: number;
  readonly parkCode: WriteIntentParkCode;
  readonly authorityReason: WriteAuthorityReason;
  readonly operatorMessage: string;

  constructor(input: Readonly<{
    writeIntentId: string;
    generation: number;
    intentVersion: number;
    parkCode: WriteIntentParkCode;
    authorityReason: WriteAuthorityReason;
    message: string;
    operatorMessage?: string;
    cause?: unknown;
  }>) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "PostFenceWriteFailure";
    this.writeIntentId = input.writeIntentId;
    this.generation = input.generation;
    this.intentVersion = input.intentVersion;
    this.parkCode = input.parkCode;
    this.authorityReason = input.authorityReason;
    this.operatorMessage = input.operatorMessage ?? input.message;
  }
}

/* ── injected seams ──────────────────────────────────────────────────────── */

/** The authority surface the sequencer needs; `AuthorityDatabase` satisfies it. */
export type WriteSequencerRepositories = Omit<AuthorityRepositories, "runs"> & {
  readonly runs: Pick<AuthorityRepositories["runs"], "get">;
};

export interface WriteSequencerAuthority {
  readonly evidenceSchemaHash?: EvidenceSchemaReader;
  readonly authority: WriteSequencerRepositories;
  withAuthorityTransaction<Result>(work: (repositories: WriteSequencerRepositories) => Result): Result;
  commitWriteAttempt(input: unknown, checkpoint: unknown): AtomicWriteCommitReport;
  commitRecheckedParkedWrite(input: unknown): AtomicWriteCommitReport;
  settleResolvedParkedAbsence(input: unknown): WriteIntentRecord;
}

type TransactionDriverOperation<Result> = (
  driver: BrowserDriver,
  ownership: Readonly<{ readonly signal: AbortSignal; retainAfterFence(): void }>,
  captureScreenshot: (boundary?: "step" | "before-submit" | "after-submit") => Promise<void>,
) => Promise<Result>;

// Use the same session manager bound by the worker loop; recovery binds retained config separately.
export interface TransactionSessionHost {
  withDriver<Result>(
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    operation: (driver: BrowserDriver, captureScreenshot: () => Promise<void>) => Promise<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  ): Promise<Result>;
  withTransactionDriver<Result>(
    need: SessionNeed,
    instance: string | undefined,
    signal: AbortSignal,
    operation: TransactionDriverOperation<Result>,
    screenshotOwner?: Readonly<{ taskId: TaskId; nodeId: string; attempt: number; log: Pick<TaskLogger, "warn">; sampleLabels?: readonly string[] }>,
  ): Promise<Result>;
  closeAll(reason: "parked"): Promise<void>;
}

export interface WriteSequencerHooks {
  afterSequencedStep?(step: SequencedWriteCommitStep): void;
}

import { isOwnerLost, lifecycleCommandId, requireLifecycleApplied, rethrowIfOwnerLost, RunLifecycleRefusedError, type RunContinuationPort, type WorkerRunLifecyclePort } from "../../runs/lifecycle/run-record-service.js";

export interface WriteSequencerDependencies {
  readonly flushDiagnostics?: () => Promise<void>;
  readonly lifecycle: Pick<WorkerRunLifecyclePort, "workerTransition">;
  readonly stores: TaskStoreRegistry;
  readonly authority: WriteSequencerAuthority;
  readonly sessions: TransactionSessionHost;
  readonly emitter: SpanEmitter;
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly scheduler: MonotonicDeadlineScheduler;
  /** Immutable per-invocation task bound (ref execution-and-sessions ); no default, no opt-out. */
  readonly taskDeadlineMs: number;
  /** The acting operator identity from the config domain (ref clock-config-secrets); never fabricated. */
  readonly operator: unknown;
  readonly log: TaskLogger;
  readonly hooks?: WriteSequencerHooks;
}

export interface ProductionWriteSequencer extends WriteSequencer {
  executeDryRun(context: WriteSequencerContext): Promise<TransactionDryRunPreview>;
}

/* ── dry-run preview (ref workflow-model: prepare + observe, zero intent/fence) ─── */


import {
  DryRunProbeObservationSchema,
  TransactionDryRunPreviewSchema,
  type TransactionDryRunPreview,
} from "../../../rules/write-safety/write-safety-primitives.js";
export { TransactionDryRunPreviewSchema };
export type { TransactionDryRunPreview };

/* ── small helpers ───────────────────────────────────────────────────────── */

type TransactionRuntimeNode = Extract<RuntimeFlowNode, { kind: "transaction" }>;
type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;

const TRANSACTION_OUTCOME_SCHEMA_HASH = deriveSchemaHash(TransactionOutcomeSchema, "output");

function observeRaceLoser(error: unknown): void {
  void error;
}

function taskIndexOf(stores: TaskStoreRegistry): ReadonlyMap<string, AnyTask> {
  const index = new Map<string, AnyTask>();
  for (const store of stores.stores) {
    for (const task of Object.values(store.tasks)) index.set(task.contract.id, task);
  }
  return index;
}

function systemOf(taskId: string) {
  return BrowserSystemIdSchema.parse(taskId.slice(0, taskId.lastIndexOf("/")));
}

function readInputPath(value: unknown, path: string, owner: string): string {
  let current: unknown = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
      throw new Error(`${owner}: commit input has no value at subject path "${path}"`);
    }
    current = Reflect.get(current, segment);
  }
  return z.string().min(1).parse(current);
}

// Normalize EID and name only by their declared match rules; combined eid-and-name has no supported contract.
function normalizeSubjectIdentifier(
  identity: "eid" | "name" | "eid-and-name",
  raw: string,
  owner: string,
): string {
  if (identity === "eid") {
    const normalized = raw.replaceAll(/\s+/gu, "");
    if (!/^\d{6,10}$/.test(normalized)) {
      throw new Error(`${owner}: subject identifier does not normalize to an EID (6–10 digits)`);
    }
    return normalized;
  }
  if (identity === "name") {
    const normalized = raw.trim().toLowerCase().replaceAll(/\s+/gu, " ");
    if (normalized.length === 0) throw new Error(`${owner}: subject name is empty after normalization`);
    return normalized;
  }
  throw new Error(
    `${owner}: eid-and-name subject matching has no registered value format yet; `
    + "it lands with its first real contract rather than a guessed combination",
  );
}

function subjectBindingDigest(identifierKind: string, normalized: string): Fingerprint {
  return FingerprintSchema.parse(sha256Hex(`hrauto:subject-binding:v1\0${identifierKind}\0${normalized}`));
}

function displaySuffixOf(normalized: string): string {
  const raw = normalized.slice(-4).replaceAll(/[^A-Za-z0-9*@._-]/gu, "*");
  return raw.length >= 2 ? raw : `${raw}**`.slice(0, 2);
}


async function raceAbortable<Result>(
  operation: Promise<Result>,
  signal: AbortSignal,
  label: string,
): Promise<Result> {
  operation.catch(observeRaceLoser);
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted before it started`);
  }
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted`));
    };
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    removeAbort();
  }
}

const RunnableTaskSchema = z.custom<(args: {
  input: unknown;
  ctx: Readonly<Record<string, unknown>>;
}) => Promise<unknown>>((value) => typeof value === "function", "task implementation requires run");

/* ── bounded task invocation + the shared idempotency-probe read ─────────── */

export interface BoundedTaskDeps {
  readonly clock: Clock;
  readonly scheduler: MonotonicDeadlineScheduler;
  readonly taskDeadlineMs: number;
  readonly log: TaskLogger;
}

export interface BoundedTaskRecordBatch {
  readonly recordedAt: string;
  readonly points: readonly DataPoint[];
}

interface BoundedTaskResult {
  readonly raw: unknown;
  readonly recorded: readonly DataPoint[];
}

type BoundedTaskSettlement =
  | Readonly<{ state: "fulfilled"; result: BoundedTaskResult }>
  | Readonly<{ state: "rejected"; error: unknown }>;

interface BoundedTaskInvocation {
  /** The ordinary deadline/cancellation race used by non-fenced task lanes. */
  readonly bounded: Promise<BoundedTaskResult>;
  /** The callback itself, including a non-cooperative tail that ignores abort. */
  readonly settlement: Promise<BoundedTaskSettlement>;
}

export function beginBoundedTask(
  deps: BoundedTaskDeps,
  taskId: TaskId,
  signal: AbortSignal,
  run: (
    innerSignal: AbortSignal,
    recordData: (point: DataPoint | readonly DataPoint[]) => void,
  ) => Promise<unknown>,
  onRecord?: (batch: BoundedTaskRecordBatch) => void,
): BoundedTaskInvocation {
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const recorded: DataPoint[] = [];
  const recordData = (pointInput: DataPoint | readonly DataPoint[]): void => {
    const batch = Array.isArray(pointInput) ? pointInput : [pointInput];
    if (batch.length === 0) throw new Error(`task ${taskId} recordData batch cannot be empty`);
    const points = Object.freeze(batch.map((point) => DataPointSchema.parse(point)));
    recorded.push(...points);
    if (onRecord !== undefined) {
      // ONE wall-clock read per call. The sink reuses this instant for both
      // `ts` and `observedAt`; it never asks the clock again.
      const recordedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
      onRecord(Object.freeze({ recordedAt, points }));
    }
  };
  const controller = new AbortController();
  const forwardAbort = (): void => {
    controller.abort(signal.reason instanceof Error ? signal.reason : new Error(`${taskId} was aborted`));
  };
  if (signal.aborted) forwardAbort();
  signal.addEventListener("abort", forwardAbort, { once: true });
  const deadline = deps.scheduler.schedule(
    deps.clock.monotonicMs() + deps.taskDeadlineMs,
    () => {
      controller.abort(new Error(
        `${taskId} exceeded its immutable ${String(deps.taskDeadlineMs)}ms task deadline`,
      ));
    },
  );
  const operation = Promise.resolve().then(() => run(controller.signal, recordData));
  const settlement: Promise<BoundedTaskSettlement> = operation.then(
    (raw) => ({ state: "fulfilled", result: { raw, recorded } }),
    (error: unknown) => ({ state: "rejected", error }),
  );
  const bounded = (async (): Promise<BoundedTaskResult> => {
    try {
      const raw = await raceAbortable(
        operation,
        controller.signal,
        taskId,
      );
      return { raw, recorded };
    } finally {
      deadline.cancel();
      signal.removeEventListener("abort", forwardAbort);
    }
  })();
  return { bounded, settlement };
}

/** Every task invocation races a mandatory injected monotonic deadline (ref execution-and-sessions ). */
export async function invokeBoundedTask(
  deps: BoundedTaskDeps,
  taskId: TaskId,
  signal: AbortSignal,
  run: (
    innerSignal: AbortSignal,
    recordData: (point: DataPoint | readonly DataPoint[]) => void,
  ) => Promise<unknown>,
  onRecord?: (batch: BoundedTaskRecordBatch) => void,
): Promise<BoundedTaskResult> {
  return await beginBoundedTask(
    deps,
    taskId,
    signal,
    run,
    onRecord,
  ).bounded;
}

function taskCtx(
  taskId: TaskId,
  signal: AbortSignal,
  recordData: (point: DataPoint | readonly DataPoint[]) => void,
  log: TaskLogger,
) {
  return {
    signal,
    log,
    fail: (code: string, message: string, options?: Readonly<{
      subject?: string; transient?: boolean; cause?: unknown;
    }>): never => {
      throw new TaskError(taskId, code, message, options);
    },
    recordData,
  } as const;
}

export interface ProbeReadDeps extends BoundedTaskDeps {
  readonly stores: TaskStoreRegistry;
  readonly sessions: Pick<TransactionSessionHost, "withDriver">;
  readonly retainCallback?: (settlement: Promise<unknown>) => void;
}

/** The runtime probe verdict — the exact output of `probeVerdictSchema(proofSchema)`. */
export type RuntimeProbeVerdict = z.output<ReturnType<typeof probeVerdictSchema>>;


export async function executeIdempotencyProbe(
  deps: ProbeReadDeps,
  input: Readonly<{
    commitContract: AnyCommitTaskContract;
    commitInput: unknown;
    transactionId?: string;
    parkedRecheck?: boolean;
    instance: string;
    signal: AbortSignal;
    screenshotOwner?: Readonly<{ nodeId: string; attempt: number; log: Pick<TaskLogger, "warn"> }>;
    onRecord?: (taskId: TaskId, batch: BoundedTaskRecordBatch) => void;
    onTaskSignal?: (signal: AbortSignal) => void;
  }>,
): Promise<z.output<ReturnType<typeof probeVerdictSchema>>> {
  const { commitContract } = input;
  const completion = commitContract.writeSafety.completion;
  if (input.transactionId !== undefined && !acceptsRecheckTransactionId(completion)) {
    throw new Error("write-recheck-transaction-id-unsupported");
  }
  const payPathRecheck = input.parkedRecheck === true && completion.kind !== "receipt"
    && completion.verify.taskId === "ucpath/verify-paypath-work-study";
  const useVerifier = completion.kind !== "receipt" && (input.transactionId !== undefined || payPathRecheck);
  const probeRef = useVerifier ? completion.verify : commitContract.writeSafety.idempotency.probe;
  const probeTask = taskIndexOf(deps.stores).get(probeRef.taskId);
  if (probeTask === undefined) throw new Error(`no store implements idempotency probe ${probeRef.taskId}`);
  if (probeTask.contract.effect !== "read") {
    throw new Error(`idempotency probe ${probeRef.taskId} is not a read task`);
  }
  const need = probeTask.impl.sessions[0];
  if (need === undefined) {
    throw new Error(`idempotency probe ${probeRef.taskId} declares no browser session need`);
  }
  let probeInput: unknown;
  try {
    probeInput = probeTask.contract.input.parse(input.transactionId === undefined ? input.commitInput
      : { ...UcpathTerminationTargetSchema.parse(input.commitInput), transactionId: input.transactionId });
  } catch (error) {
    throw new Error(
      `idempotency probe ${probeRef.taskId} cannot bind the commit input; a dedicated probe input `
      + "binding has not been declared for this contract",
      { cause: error },
    );
  }
  const proofSchema = commitContract.writeSafety.completion.proofSchema;
  const raw = await deps.sessions.withDriver(need, input.instance, input.signal, async (driver, captureScreenshot) => {
    const invocation = beginBoundedTask(deps, probeRef.taskId, input.signal, (innerSignal, recordData) => {
      input.onTaskSignal?.(innerSignal);
      const run = RunnableTaskSchema.parse(probeTask.impl.run);
      return run({
        input: probeInput,
        ctx: { ...taskCtx(probeRef.taskId, innerSignal, recordData, deps.log), driver },
      });
    }, input.onRecord === undefined ? undefined : (batch) => input.onRecord?.(probeRef.taskId, batch));
    deps.retainCallback?.(invocation.settlement);
    const { raw: output } = await invocation.bounded;
    if (input.screenshotOwner !== undefined) await captureScreenshot();
    return output;
  }, input.screenshotOwner === undefined ? undefined : { ...input.screenshotOwner, taskId: probeRef.taskId });
  try {
    const verdict = probeVerdictSchema(proofSchema).parse(probeTask.contract.output.parse(raw));
    if (payPathRecheck && verdict.state === "present") {
      // shortcut: SS Smart HR lacks position and attempt identity, upgrade when UCPath exposes both.
      return { state: "unknown", reason: "SS Smart HR does not identify the reviewed position and fenced PayPath Save",
        observedAt: IsoInstantSchema.parse(deps.clock.now().toISOString()) };
    }
    if (input.transactionId !== undefined && verdict.state === "present") {
      const target = UcpathTerminationTargetSchema.parse(input.commitInput);
      const observed = z.object({ emplId: z.string(), effectiveDate: z.string(), transactionId: z.string() }).parse(verdict.proof);
      if (observed.transactionId !== input.transactionId || observed.emplId !== target.emplId
        || observed.effectiveDate !== target.effectiveDate) throw new Error("write-recheck-transaction-identity-mismatch");
    }
    return verdict;
  } catch (error) {
    throw new Error(
      `idempotency probe ${probeRef.taskId} output does not parse as a ProbeVerdict; a probe that `
      + "cannot state present/absent/ambiguous/unknown has no fail-closed reading",
      { cause: error },
    );
  }
}



export type SequencedRunTransition =
  | Readonly<{ kind: "advance-running"; claim: RunClaimToken; claimedAt: string;
      port: Pick<WorkerRunLifecyclePort, "workerTransition"> }>
  | Readonly<{ kind: "resume-queued"; startAt: string; commandId: string; port: RunContinuationPort }>;

export interface SequencedWriteCommitResult {
  readonly report: AtomicWriteCommitReport;
  readonly run: RunRecord;
}

function requireRecoveryIdentity(intent:WriteIntentRecord|undefined) {
  if(intent === undefined || intent.status === "observed-present") throw new Error("write-recovery-attempt-identity-missing");
  return intent;
}

// Bundle settlement commits the intent, checkpoint, outboxes and run transition atomically or leaves all unsettled.
export function executeSequencedWriteCommit(
  authority: WriteSequencerAuthority,
  input: unknown,
  transition: SequencedRunTransition,
  hooks?: WriteSequencerHooks,
): SequencedWriteCommitResult {
  const parsed = SequencedWriteCommitInputSchema.parse(input);
  const commandId = lifecycleCommandId(`write-${transition.kind}`, {
    runId: parsed.run.runId, expectedVersion: parsed.run.expectedVersion,
    writeIntentId: parsed.commit.writeIntentId, generation: parsed.commit.generation,
    ...(transition.kind === "resume-queued" ? { sourceCommandId: transition.commandId } : {}),
  });
  return authority.withAuthorityTransaction((repositories) => {
    const current = repositories.runs.get(parsed.run.runId);
    if (current === undefined) throw new Error(`run ${parsed.run.runId} does not exist`);
    const intent = repositories.writeIntents.get(parsed.commit.writeIntentId);
    const evidenceFingerprint = FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(
      valueFreeProtectedData(parsed, retainedRunProtectedBindings(current)),
    )));
    const advance = () => transition.kind === "advance-running"
      ? transition.port.workerTransition({ commandId, ...parsed.run, claim: transition.claim, evidenceFingerprint,
          lifecycle: { state: "running", workerId: transition.claim.workerId, claimedAt: transition.claimedAt,
            heartbeatAt: parsed.commit.confirmedAt, currentNodeId: NodeIdSchema.parse(parsed.checkpoint.nodeId) } })
      : transition.port.transition({ commandId, runId: parsed.run.runId, expectedVersion: parsed.run.expectedVersion,
          evidenceFingerprint, lifecycle: { state: "queued" }, writeResolution: {kind:"recovery",writeIntentId:parsed.commit.writeIntentId,generation:parsed.commit.generation,writeAttemptId:requireRecoveryIdentity(intent).currentAttemptId,bindingProofDigest:requireRecoveryIdentity(intent).bindingProofDigest,decision:"present"},
          startAt: NodeIdSchema.parse(transition.startAt) });
    if (intent?.status === "committed") {
      const outcome = advance();
      const run = requireLifecycleApplied(outcome);
      if (outcome.state !== "applied-already") throw new Error("committed write has no exact lifecycle settlement replay");
      const report = AtomicWriteCommitReportSchema.parse({ state: "committed", intent,
        attempt: repositories.writeAttempts.get(intent.currentAttemptId),
        ...(() => {
          const event = repositories.timelineEvents.get(lifecycleCommandId("timeline-operation-confirmed", { writeIntentId: intent.writeIntentId, generation: intent.generation }));
          if (event === undefined) throw new Error("confirmed-history-replay-missing");
          const restored = reconstructConfirmedOperation(repositories, event);
          return { transaction: restored.ledger, committedSpan: restored.span };
        })(),
      });
      const checkpoint = repositories.runCheckpoints.get(parsed.checkpoint.workflowId, parsed.checkpoint.itemId,
        parsed.checkpoint.nodeId, parsed.checkpoint.attempt, parsed.checkpoint.claimGeneration);
      if (canonicalJsonStringify(checkpoint) !== canonicalJsonStringify(parsed.checkpoint)
        || canonicalJsonStringify(report.transaction) !== canonicalJsonStringify(parsed.commit.transaction)
        || canonicalJsonStringify(report.committedSpan) !== canonicalJsonStringify(parsed.commit.committedSpan)
        || canonicalJsonStringify(intent.completionProof) !== canonicalJsonStringify(parsed.commit.completionProof)
        || intent.confirmedAt !== parsed.commit.confirmedAt || intent.generation !== parsed.commit.generation) {
        throw new Error("write settlement replay differs from its durable evidence");
      }
      return Object.freeze({ report, run });
    }
    if (current.version !== parsed.run.expectedVersion) {
      throw new RunLifecycleRefusedError({ state: "refused", refusal: {
        reason: "conflict", currentVersion: current.version,
      } });
    }
    if (transition.kind === "advance-running") {
      if (parsed.run.claim !== undefined
        && (parsed.run.claim.workerId !== transition.claim.workerId
          || parsed.run.claim.claimGeneration !== transition.claim.claimGeneration)) {
        throw new Error(`run ${parsed.run.runId} beat-⑦ bundle claim disagrees with the transition claim`);
      }
      const held = runClaim(current);
      if (held === undefined || held.workerId !== transition.claim.workerId
        || held.claimGeneration !== transition.claim.claimGeneration) {
        throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
      }
      if (current.lifecycle.state !== "running" || current.lifecycle.claimedAt !== transition.claimedAt) {
        throw new Error("beat ⑦ requires the exact running claim holder");
      }
    } else if (current.lifecycle.state !== "parked-write"
      || current.lifecycle.writeIntentId !== parsed.commit.writeIntentId
      || current.lifecycle.intentGeneration !== parsed.commit.generation) {
      throw new Error("resume-queued settlement requires the exact parked write intent and generation");
    }
    const report = intent?.status === "parked" && intent.recheck !== undefined && transition.kind === "advance-running"
      ? authority.commitRecheckedParkedWrite({ commit: parsed.commit, checkpoint: parsed.checkpoint,
          expectedIntentVersion: intent.version, claim: transition.claim,
          resolution: ParkedWriteResolutionBindingSchema.parse({ commandId: intent.recheck.commandId, auditId: intent.recheck.auditId, expectedRunVersion: intent.recheck.expectedRunVersion,
            writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId, generation: intent.generation,
            bindingProofDigest: intent.bindingProofDigest, idempotencyKeyDigest: intent.idempotencyKeyDigest,
            runId: intent.runId, runAttempt: intent.runAttempt, decision: "present", resolvedAt: parsed.commit.confirmedAt }) })
      : authority.commitWriteAttempt(parsed.commit, parsed.checkpoint);
    hooks?.afterSequencedStep?.("commit-write-attempt");
    repositories.runCheckpoints.insert(parsed.checkpoint);
    hooks?.afterSequencedStep?.("transaction-checkpoint");
    const run = requireLifecycleApplied(advance());
    hooks?.afterSequencedStep?.("run-transition");
    return Object.freeze({ report, run });
  });
}

/* ── outbox / checkpoint builders (shared with recovery + resolution) ────── */

export interface CommitSettlementIdentity {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly nodeId: string;
  readonly run: RunRecord;
  readonly intent: Extract<WriteIntentRecord,{status:"attempting"|"parked"}>;
  readonly commitContract: AnyCommitTaskContract;
  readonly operator: ActorId;
  readonly implFingerprint: Fingerprint;
}

export interface CommittedSettlementInput extends CommitSettlementIdentity {
  readonly proofSource: "normal-output" | "recovery-probe" | "operator-attestation";
  readonly proofValue: JsonValue;
  readonly outputValue: JsonValue;
  readonly confirmedAt: string;
  readonly ids: IdFactory;
}


export function buildCommittedSettlement(input: CommittedSettlementInput): {
  readonly commit: unknown;
  readonly checkpoint: RunCheckpointRecord;
  readonly outcome: TransactionOutcome;
} {
  const { intent, run, commitContract } = input;
  const envelope = run.envelope;
  const proofSchemaHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
  const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
  const confirmedAt = IsoInstantSchema.parse(input.confirmedAt);
  const instance = envelope.resolvedInstance[intent.system];
  if (instance === undefined) {
    throw new Error(
      `run ${envelope.runId} resolved no ${intent.system} instance at enqueue; a ledger entry cannot fabricate one`,
    );
  }
  const outcome = TransactionOutcomeSchema.parse({
    disposition: "committed",
    proofSource: input.proofSource,
    proof: { schemaHash: proofSchemaHash, value: input.proofValue },
    output: { schemaHash: outputSchemaHash, value: input.outputValue },
    confirmedAt,
  });
  const subject = intent.bindingProof.kind === "subject-match"
    ? { state: "present", value: intent.bindingProof.expected }
    : { state: "absent" };
  const completionKind = commitContract.writeSafety.completion.kind;
  const transaction = {
        workflowId: intent.workflowId,
        itemId: intent.itemId,
        system: intent.system,
        idempotencyKey: intent.idempotencyKey,
        idempotencyKeyDigest: intent.idempotencyKeyDigest,
        writeIntentId: intent.writeIntentId,
        intentGeneration: intent.generation,
        proof: { schemaHash: proofSchemaHash, value: input.proofValue },
        completionKind,
        proofSource: input.proofSource,
        bindingProofDigest: intent.bindingProofDigest,
        subject,
        runId: envelope.runId,
        traceId: envelope.traceId,
        attempt: envelope.attempt,
        operator: input.operator,
        instance,
        configFingerprint: envelope.configFingerprint,
        dryRun: false,
        fencedAt: intent.fencedAt,
        confirmedAt,
        externalOccurredAt: { state: "absent" },
      };
  const committedSpan = {
      kind: "write-committed-span",
      writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation,
      runId: envelope.runId,
      traceId: envelope.traceId,
      workflowId: intent.workflowId,
      itemId: intent.itemId,
      attempt: envelope.attempt,
      system: intent.system,
      idempotencyKey: intent.idempotencyKey,
      idempotencyKeyDigest: intent.idempotencyKeyDigest,
      bindingProofDigest: intent.bindingProofDigest,
      occurredAt: confirmedAt,
      outcome,
    };
  const checkpoint = buildTransactionCheckpoint(input, outcome, confirmedAt, input.proofSource);
  const commit = {
    writeIntentId: intent.writeIntentId,
    generation: intent.generation,
    completionProof: { schemaHash: proofSchemaHash, value: input.proofValue },
    confirmedAt,
    outcome,
    transaction,
    committedSpan,
  };
  return Object.freeze({ commit, checkpoint, outcome });
}

function buildTransactionCheckpoint(
  identity: CommitSettlementIdentity,
  outcome: TransactionOutcome,
  writtenAt: string,
  proofSource: string,
): RunCheckpointRecord {
  const envelope = identity.run.envelope;
  const instant = IsoInstantSchema.parse(writtenAt);
  const provenance = transactionCheckpointProvenance(outcome, instant);
  return RunCheckpointRecordSchema.parse({
    workflowId: identity.descriptor.id,
    itemId: envelope.itemId,
    nodeId: identity.nodeId,
    attempt: envelope.attempt,

    claimGeneration: identity.run.claimGeneration,
    runId: envelope.runId,
    output: {
      schemaHash: TRANSACTION_OUTCOME_SCHEMA_HASH,
      value: JsonValueSchema.parse(outcome),
      ...(retainedRunProtectedBindings(identity.run).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(identity.run) }),
    },
    descriptorVersion: proofSource === "recovery-probe" ? envelope.descriptorVersion : identity.descriptor.version,
    contractFingerprint: proofSource === "recovery-probe" ? envelope.contractFingerprint : identity.descriptor.contractFingerprint,
    implFingerprint: identity.implFingerprint,
    provenance,
    writtenAt: instant,
  });
}

/* ── the sequencer ───────────────────────────────────────────────────────── */

export function createWriteSequencer(deps: WriteSequencerDependencies): ProductionWriteSequencer {
  const operator = ActorIdSchema.parse(deps.operator);
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const taskIndex = taskIndexOf(deps.stores);
  const instant = () => IsoInstantSchema.parse(deps.clock.now().toISOString());

  function requireTask(taskId: string, role: string): AnyTask {
    const task = taskIndex.get(taskId);
    if (task === undefined) throw new Error(`no store implements ${role} task ${taskId}`);
    return task;
  }

  type ProbeRole = "probe" | "reuse-probe";
  type TransactionTaskRole = ProbeRole | "prepare" | "commit" | "verify";
  type StepOutcome = "done" | "failed" | "cancelled";
  type BufferedTaskLog = Readonly<{ level: keyof TaskLogger; message: string; fields?: Readonly<Record<string, string | number | boolean>> }>;

  function reportDiagnosticFailure(context: WriteSequencerContext): void {
    try {
      if (context.onDiagnosticDeliveryFailure !== undefined) context.onDiagnosticDeliveryFailure();
      else deps.log.warn("Transaction diagnostic delivery failed.", { nodeId: String(context.node.id) });
    } catch { /* diagnostic health is non-authoritative */ }
  }

  const bufferTaskLog = (record: (entry: BufferedTaskLog) => void): TaskLogger => ({
    debug(message, fields) { record({ level: "debug", message, ...(fields === undefined ? {} : { fields }) }); },
    info(message, fields) { record({ level: "info", message, ...(fields === undefined ? {} : { fields }) }); },
    warn(message, fields) { record({ level: "warn", message, ...(fields === undefined ? {} : { fields }) }); },
  });

  function transactionTaskSpanPath(context: WriteSequencerContext, role: TransactionTaskRole): string {
    const base = `${TraceIdSchema.parse(context.run.envelope.traceId)}/${String(context.node.id)}`;
    const generation = context.claim.claimGeneration;
    if (context.node.commit.uses.id === "ucpath/save-emergency-contact" && (role === "probe" || role === "reuse-probe")) {
      // Reserve two probe spans per claim: the initial read and the read of the winning Save.
      const ordinal = BigInt(generation) * 2n - (role === "probe" ? 1n : 0n);
      return `${base}/probe#${String(ordinal)}`;
    }
    return `${base}/${role}#${String(generation)}`;
  }

  function observedBatchEvent(
    context: WriteSequencerContext,
    role: TransactionTaskRole,
    taskId: TaskId,
    batch: BoundedTaskRecordBatch,
  ): ExecutorSpanEvent {
    const envelope = context.run.envelope;
    const trace = TraceIdSchema.parse(envelope.traceId);
    const execution = {
      runId: envelope.runId,
      traceId: trace,
      attempt: envelope.attempt,
      workflowId: context.descriptor.id,
      nodeId: String(context.node.id),
      taskId,
    } as const;
    const points: readonly RecordedDataPoint[] = Object.freeze(batch.points.map((point) =>
      RecordedDataPointSchema.parse({ ...point, execution, recordedAt: batch.recordedAt })));
    const spanPath = transactionTaskSpanPath(context, role);
    const redacted = redactObservedDataPoints(taskId, points, { runInput: context.run.input, spanPath });
    return ExecutorSpanEventSchema.parse({
      t: "data.observed",
      ts: batch.recordedAt,
      workflow: context.descriptor.id,
      runId: envelope.runId,
      attempt: envelope.attempt,
      traceId: trace,
      spanPath,
      parentSpanPath: trace,
      nodeId: String(context.node.id),
      taskId,
      observedAt: batch.recordedAt,
      points: redacted,
    });
  }

  function resolvedInstanceFor(context: WriteSequencerContext, system: string): string {
    const instance = context.run.envelope.resolvedInstance[BrowserSystemIdSchema.parse(system)];
    if (instance === undefined) {
      throw new Error(
        `run ${context.run.envelope.runId} resolved no ${system} instance at enqueue, `
        + "and this transaction needs one",
      );
    }
    return instance;
  }

  /** Beat ③ — kernel-owned fresh subject observation on the staged page. */
  async function buildBindingProof(input: Readonly<{
    driver: BrowserDriver;
    subject: SubjectBindingSpec;
    commitContract: AnyCommitTaskContract;
    commitInput: unknown;
    context: WriteSequencerContext;
    leaseId: string;
    stagedPageState: string;
    afterPrepareSpanPath: string;
  }>): Promise<WriteBindingProof> {
    const { subject, commitContract, context } = input;
    const envelope = context.run.envelope;
    const observedAt = instant();
    const base = {
      version: 1,
      proofId: WriteBindingProofIdSchema.parse(deps.ids.uuid()),
      runId: envelope.runId,
      attempt: envelope.attempt,
      leaseId: LeaseIdSchema.parse(input.leaseId),
      taskId: commitContract.id,
      pageStateId: PageStateIdSchema.parse(input.stagedPageState),
      observedAt,
      afterPrepareSpanPath: input.afterPrepareSpanPath,
    };
    if (subject.kind === "none") {
      if (subject.reviewedReasonId === undefined) {
        throw new Error(`${commitContract.id} unscoped commit carries no reviewed reason; refusing to fence`);
      }
      return WriteBindingProofSchema.parse(UnscopedBindingProofSchema.parse({
        ...base,
        kind: "unscoped",
        reviewedReasonId: subject.reviewedReasonId,
      }));
    }
    if (subject.kind === "artifact") {
      throw new Error(
        `${commitContract.id}: artifact subject binding lands with the first artifact commit store; `
        + "refusing to fence without a verified observation arm",
      );
    }
    const expectedRaw = readInputPath(input.commitInput, subject.expected.fromInput, commitContract.id);
    const expectedNormalized = normalizeSubjectIdentifier(subject.expected.identity, expectedRaw, commitContract.id);
    const reader: unknown = Reflect.get(input.driver, "read");
    if (typeof reader !== "function") {
      throw new Error(
        `${commitContract.id}: the ${input.driver.system} driver exposes no semantic read() for subject `
        + `observation ${subject.observe}; refusing to fence without a fresh observation`,
      );
    }
    let observedRaw: unknown;
    try {
      observedRaw = await raceAbortable(
        Promise.resolve().then((): Promise<unknown> => {
          const result: unknown = Reflect.apply(reader, input.driver, [subject.observe]);
          return Promise.resolve(result);
        }),
        context.signal,
        `${commitContract.id} subject observation`,
      );
    } catch {
      // Subject-read exceptions can contain protected values; retain the named refusal.
      throw new Error(
        `${commitContract.id}: subject observation ${subject.observe} failed on the staged page — `
        + "zero fence, zero click; inspect the bound observation and driver diagnostics",
      );
    }
    const observedText = z.string().min(1).parse(observedRaw);
    const observedNormalized = normalizeSubjectIdentifier(subject.expected.identity, observedText, commitContract.id);
    const identifierKind = subject.expected.identity === "name" ? "email" : "eid";
    const expectedEvidence = SubjectEvidenceSchema.parse({
      kind: "person",
      identifierKind: identifierKind === "eid" ? "eid" : "email",
      bindingDigest: subjectBindingDigest(subject.expected.identity, expectedNormalized),
      displaySuffix: displaySuffixOf(expectedNormalized),
    });
    const observedEvidence = SubjectEvidenceSchema.parse({
      kind: "person",
      identifierKind: identifierKind === "eid" ? "eid" : "email",
      bindingDigest: subjectBindingDigest(subject.expected.identity, observedNormalized),
      displaySuffix: displaySuffixOf(observedNormalized),
    });
    if (expectedNormalized !== observedNormalized) {
      throw new Error(
        `${commitContract.id}: staged-page subject does not match commit-input subject — subject mismatch, `
        + "zero fence, zero click; reopen the target and verify the run's subject binding",
      );
    }
    return WriteBindingProofSchema.parse(SubjectProofSchema.parse({
      ...base,
      kind: "subject-match",
      observationId: subject.observe,
      expected: expectedEvidence,
      observed: observedEvidence,
      match: "match",
    }));
  }

  /** The staged page-state identity the binding proof binds (see module NOTE). */
  function stagedPageStateOf(prepareOutput: unknown, prepareContract: AnyPrepareTaskContract): string {
    if (prepareOutput === null || typeof prepareOutput !== "object"
      || !Object.hasOwn(prepareOutput, "stagedPageState")) {
      throw new Error(
        `${prepareContract.id}: prepare output carries no "stagedPageState" page-state identity; `
        + "the binding proof cannot name the exact staged page, so the transaction refuses to fence",
      );
    }
    return PageStateIdSchema.parse(Reflect.get(prepareOutput, "stagedPageState"));
  }

  function recordTaskSpan(
    context: WriteSequencerContext,
    role: TransactionTaskRole,
    outcome?: StepOutcome,
  ): ExecutorSpanEvent {
    const envelope = context.run.envelope;
    const trace = TraceIdSchema.parse(envelope.traceId);
    const spanPath = transactionTaskSpanPath(context, role);
    const at = instant();
    const identity = { attempt: envelope.attempt, execution: spanPath, at };
    try {
      deps.authority.authority.runStateFacts.step(envelope.runId, context.claim, outcome === undefined
        ? { kind: "step-started", ...identity, name: role }
        : { kind: "step-finished", ...identity, outcome, notRunReason: null });
    } catch (error) {
      if (error instanceof WorkerControlRefusal && error.message === "worker-execution-lost") {
        throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
      }
      throw error;
    }
    return ExecutorSpanEventSchema.parse({
      t: outcome === undefined ? "span.started" : "span.ended",
      kind: "task",
      ts: at,
      workflow: context.descriptor.id,
      runId: envelope.runId,
      attempt: envelope.attempt,
      traceId: trace,
      spanPath,
      parentSpanPath: trace,
      ...(outcome === undefined ? { name: role } : { outcome }),
    });
  }

  function startTaskStep(context: WriteSequencerContext, role: TransactionTaskRole) {
    const start = recordTaskSpan(context, role);
    let reportStartDeliveryFailure: (() => void) | undefined;
    try { deps.emitter.emit(start); }
    catch { reportStartDeliveryFailure = () => reportDiagnosticFailure(context); }
    return (outcome: StepOutcome) => {
      const end = recordTaskSpan(context, role, outcome);
      reportStartDeliveryFailure?.();
      return end;
    };
  }

  function bufferTaskStep(context: WriteSequencerContext, role: TransactionTaskRole) {
    const recordFinish = startTaskStep(context, role);
    const deliveries: (() => void)[] = [];
    const log = bufferTaskLog(entry => deliveries.push(() => deps.log[entry.level](entry.message, entry.fields)));
    const observe = (taskId: TaskId, batch: BoundedTaskRecordBatch) => {
      const event = observedBatchEvent(context, role, taskId, batch);
      deliveries.push(() => deps.emitter.emit(event));
    };
    const finish = (outcome: StepOutcome) => {
      const end = recordFinish(outcome);
      for (const deliver of deliveries) {
        try { deliver(); } catch { reportDiagnosticFailure(context); }
      }
      try { deps.emitter.emit(end); }
      catch { reportDiagnosticFailure(context); }
    };
    return { log, observe, finish };
  }

  function failureMessage(error: unknown): string {
    return error instanceof Error || error instanceof z.ZodError ? sanitizeDebugText(error.message) : "non-Error thrown";
  }

  function containsSchemaFailure(error: unknown): boolean {
    if (error instanceof z.ZodError) return true;
    if (error instanceof AggregateError) {
      return error.errors.some((entry) => containsSchemaFailure(entry))
        || (error.cause !== undefined && containsSchemaFailure(error.cause));
    }
    return error instanceof Error && error.cause !== undefined && containsSchemaFailure(error.cause);
  }

  function aggregateSecondaryFailure(
    primary: unknown,
    secondary: unknown,
    label: string,
  ): AggregateError {
    return new AggregateError(
      [primary, secondary],
      `${label}: ${failureMessage(primary)}; secondary failure: ${failureMessage(secondary)}`,
      { cause: primary },
    );
  }

  /** Emit the failed (or, before the fence under a pending pause or stop, cancelled) terminal beat without replacing the task's primary failure. */
  function preserveTaskFailure(
    context: WriteSequencerContext,
    role: TransactionTaskRole,
    taskFailure: unknown,
    finish: (outcome: StepOutcome) => void,
  ): unknown {
    rethrowIfOwnerLost(taskFailure);
    try {
      const current = role === "verify" ? undefined : deps.authority.authority.runs.get(context.run.envelope.runId);
      const interrupted = current !== undefined
        && (context.signal.aborted || current.pause?.state === "requested" || current.cancelRequested === true);
      finish(interrupted ? "cancelled" : "failed");
      return taskFailure;
    } catch (spanFailure) {
      // The closing fact's owner check saw the claim lost: that refusal passes on unchanged.
      if (isOwnerLost(spanFailure)) return spanFailure;
      return aggregateSecondaryFailure(
        taskFailure,
        spanFailure,
        `${role} task and failed-span emission both failed`,
      );
    }
  }

  /** Beat ① live probe on a separate read lease. */
  async function runLiveProbe(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    role: ProbeRole = "probe",
    recheck?: Readonly<{ transactionId?: string }>,
  ): Promise<RuntimeProbeVerdict> {
    const instance = resolvedInstanceFor(context, systemOf(commitContract.id));
    const step = bufferTaskStep(context, role);
    let verdict: RuntimeProbeVerdict;
    try {
      verdict = await executeIdempotencyProbe({ ...deps, log: step.log }, {
        commitContract,
        commitInput,
        parkedRecheck: recheck !== undefined,
        ...(recheck?.transactionId === undefined ? {} : { transactionId: recheck.transactionId }),
        instance,
        signal: context.signal,
        screenshotOwner: { nodeId: String(context.node.id), attempt: context.run.envelope.attempt, log: context.captureLog ?? deps.log },
        onRecord: step.observe,
      });
    } catch (error) {
      throw preserveTaskFailure(context, role, error, step.finish);
    }
    step.finish("done");
    return verdict;
  }

  async function readPrewriteProbe(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    keyDigest: string,
    businessKeyDigest: string,
    role: ProbeRole = "probe",
  ) {
    let verdict: RuntimeProbeVerdict;
    try {
      verdict = await runLiveProbe(context, commitContract, commitInput, role);
    } catch (error) {
      rethrowIfOwnerLost(error);
      throw new WriteSafetyAuthorityError(
        `pre-write probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} failed; `
          + "refusing to fence or click because the target state is unknown",
        authorityReason(context.run, "prewrite-probe-exception", "exception", error),
        error,
      );
    }
    if (verdict.state === "ambiguous" || verdict.state === "unknown") {
      const detail = verdict.state === "ambiguous"
        ? `found ${String(verdict.matches)} matches`
        : "is indeterminate";
      throw new WriteSafetyAuthorityError(
        `pre-write probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} ${detail}; `
        + "refusing to fence or click — "
        + "verify in the target system, then retry",
        authorityReason(context.run,
          verdict.state === "ambiguous" ? "prewrite-probe-ambiguous" : "prewrite-probe-unknown",
          "probe",
          verdict,
        ),
      );
    }
    if (verdict.state === "absent" && verdict.evidence.idempotencyKeyDigest !== businessKeyDigest) {
      throw new WriteSafetyAuthorityError(
        `pre-write probe absent evidence does not match ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))}; `
        + "refusing to treat foreign evidence as absence",
        authorityReason(context.run, "prewrite-probe-foreign-absence", "probe", verdict),
      );
    }
    return verdict;
  }

  async function requireHistoricalContactPresent(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    durable: WriteIntentRecord,
  ): Promise<void> {
    if (commitContract.id !== "ucpath/save-emergency-contact" || durable.status !== "committed"
      || durable.runId === context.run.envelope.runId) return;
    if (context.previewBinding !== undefined && context.previewBinding.samples.length > 0) {
      throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Preview samples cannot confirm an earlier Save.");
    }
    const verdict = await readPrewriteProbe(context, commitContract, commitInput, durable.idempotencyKeyDigest,
      durable.occurrence?.businessKeyDigest ?? durable.idempotencyKeyDigest, "reuse-probe");
    if (verdict.state === "absent") {
      throw new TaskError(commitContract.id, "WRITE_COMMITTED_EFFECT_ABSENT", ERROR_CATALOG.WRITE_COMMITTED_EFFECT_ABSENT.text);
    }
  }

  function requiresI9ReuseProof(taskId: TaskId): boolean {
    return taskId === "i9/create-profile" || taskId === "i9/create-remote-record";
  }

  async function requireFreshI9ReuseProof(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    durable: WriteIntentRecord,
  ): Promise<void> {
    if (context.previewBinding !== undefined && context.previewBinding.samples.length > 0) {
      throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Preview samples cannot confirm a saved I-9 record.");
    }
    const stored = durable.status === "committed" ? durable.completionProof
      : durable.status === "observed-present" ? durable.observedProof : undefined;
    if (stored === undefined) throw new Error("I-9 reuse requires a settled write proof");
    const verdict = await readPrewriteProbe(context, commitContract, commitInput, durable.idempotencyKeyDigest,
      (durable.status === "committed" ? durable.occurrence?.businessKeyDigest : undefined) ?? durable.idempotencyKeyDigest, "reuse-probe");
    if (verdict.state !== "present") {
      throw new TaskError(commitContract.id, "I9_WRITE_REFUSED", ERROR_CATALOG.I9_WRITE_REFUSED.text,
        { cause: new Error("i9-retained-effect-not-present") });
    }
    const completion = commitContract.writeSafety.completion;
    const observed = completion.proofSchema.parse(Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]));
    if (canonicalJsonStringify(observed) !== canonicalJsonStringify(stored.value)) {
      throw new TaskError(commitContract.id, "I9_WRITE_REFUSED", ERROR_CATALOG.I9_WRITE_REFUSED.text,
        { cause: new Error("i9-retained-proof-mismatch") });
    }
  }

  /** Persist an already-present settlement (checkpoint + run advance, one txn). */
  async function settleAlreadyPresent(input: Readonly<{
    context: WriteSequencerContext;
    commitContract: AnyCommitTaskContract;
    proofSource: "durable-intent" | "live-probe";
    proofValue: JsonValue;
    outputValue: JsonValue;
    recordObservedPresent?: unknown;
  }>): Promise<unknown> {
    const { context, commitContract } = input;
    const envelope = context.run.envelope;
    const now = instant();
    const proofSchemaHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
    const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
    const outcome = TransactionOutcomeSchema.parse({
      disposition: "already-present",
      proofSource: input.proofSource,
      proof: { schemaHash: proofSchemaHash, value: input.proofValue },
      output: { schemaHash: outputSchemaHash, value: input.outputValue },
      observedAt: now,
    });
    const checkpoint = RunCheckpointRecordSchema.parse({
      workflowId: context.descriptor.id,
      itemId: envelope.itemId,
      nodeId: String(context.node.id),
      attempt: envelope.attempt,
      claimGeneration: context.run.claimGeneration,
      runId: envelope.runId,
      output: { schemaHash: TRANSACTION_OUTCOME_SCHEMA_HASH, value: JsonValueSchema.parse(outcome),
        ...(retainedRunProtectedBindings(context.run).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(context.run) }) },
      descriptorVersion: context.descriptor.version,
      contractFingerprint: context.descriptor.contractFingerprint,
      implFingerprint: taskImplFingerprint(commitContract),
      provenance: transactionCheckpointProvenance(outcome, now),
      writtenAt: now,
    });
    deps.authority.withAuthorityTransaction((repositories) => {
      if (input.recordObservedPresent !== undefined) {
        const recorded = repositories.writeIntents.recordObservedPresent(input.recordObservedPresent);
        if (recorded.state !== "recorded-observed-present") {
          throw new Error(
            `permanent key for ${commitContract.id} was claimed concurrently while recording a live-probe `
            + "present observation; refusing to settle over the race",
          );
        }
      }
      repositories.runCheckpoints.insert(checkpoint);
      const current = repositories.runs.get(envelope.runId);
      if (current === undefined) throw new Error(`run ${envelope.runId} disappeared during settlement`);
      if (current.lifecycle.state !== "running") {
        throw new Error(`run ${envelope.runId} is ${current.lifecycle.state}; an already-present settlement requires a running claim`);
      }
      const applied = deps.lifecycle.workerTransition({
        commandId: lifecycleCommandId("sequencer-transition", { runId: envelope.runId,
          generation: context.claim.claimGeneration, version: current.version }),
        runId: envelope.runId,
        expectedVersion: current.version,
        claim: context.claim,
        lifecycle: {
          state: "running",
          workerId: current.lifecycle.workerId,
          claimedAt: current.lifecycle.claimedAt,
          heartbeatAt: now,
          currentNodeId: context.node.id,
        },
      });
      requireLifecycleApplied(applied);
    });
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return {
      disposition: "already-present",
      proofSource: input.proofSource,
      output: input.outputValue,
      proof: input.proofValue,
    };
  }


  async function reuseDurableIntent(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    durable: WriteIntentRecord,
  ): Promise<unknown> {
    const completion = commitContract.writeSafety.completion;
    const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
    const stored = durable.status === "committed"
      ? durable.completionProof
      : durable.status === "observed-present"
        ? durable.observedProof
        : undefined;
    if (stored === undefined) {
      throw new Error(`write intent ${durable.writeIntentId} is ${durable.status}; there is no proof to reuse`);
    }
    if ((deps.authority.evidenceSchemaHash?.({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, stored.schemaHash, proofSchemaHash) ?? stored.schemaHash) !== proofSchemaHash) {
      throw new Error(
        `write intent ${durable.writeIntentId} retains proof bound to schema ${stored.schemaHash.slice(0, 12)}…, `
        + `but ${commitContract.id} currently requires ${proofSchemaHash.slice(0, 12)}…; refusing to reuse drifted proof`,
      );
    }
    const proof = completion.proofSchema.parse(stored.value);
    const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
    const outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
    if (requiresI9ReuseProof(commitContract.id)) await requireFreshI9ReuseProof(context, commitContract, commitInput, durable);
    await requireHistoricalContactPresent(context, commitContract, commitInput, durable);
    return settleAlreadyPresent({
      context,
      commitContract,
      proofSource: "durable-intent",
      proofValue: JsonValueSchema.parse(proof),
      outputValue,
    });
  }

  // Fresh facts must address the exact settled permanent intent and proof before checkpoint replay can reuse a write.
  function intentMatchingCheckpoint(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    stored: RunCheckpointRecord,
    system: BrowserSystemId,
    key: string,
    keyDigest: string,
  ): WriteIntentRecord {
    // Drift first: a checkpoint from another descriptor/impl is reported as
    // drift, never dressed up as a fresh-fact mismatch.
    assertNoCheckpointDrift(context, commitContract, stored);
    const outcome = TransactionOutcomeSchema.parse(stored.output.value);
    const durable = deps.authority.authority.writeIntents.findByPermanentKey(system, key);
    const reference = idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run));
    if (durable === undefined) {
      throw new Error(
        `transaction node "${context.node.id}" holds a completed settlement, but the fresh facts derive ${reference}, `
        + "which names no permanent write intent; refusing to relabel a completed external write as the consequence "
        + "of new facts",
      );
    }
    const durableProof = durable.status === "committed"
      ? durable.completionProof
      : durable.status === "observed-present"
        ? durable.observedProof
        : undefined;
    if (durableProof === undefined) {
      throw new Error(
        `transaction node "${context.node.id}" holds a completed settlement, but the fresh facts derive ${reference}, `
        + `whose permanent intent ${durable.writeIntentId} is ${durable.status}; an unfinished write follows the `
        + "recovery-probe path under its own run and is never reused as this node's settlement",
      );
    }
    const expectedProofHash = deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output");
    const durableHash = deps.authority.evidenceSchemaHash?.({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, durableProof.schemaHash, expectedProofHash) ?? durableProof.schemaHash;
    const outcomeHash = deps.authority.evidenceSchemaHash?.({ kind: "checkpoint-proof", id: checkpointRecordKey(stored) }, stored, outcome.proof.schemaHash, expectedProofHash) ?? outcome.proof.schemaHash;
    if (durableHash !== expectedProofHash || outcomeHash !== expectedProofHash
      || canonicalJsonStringify({ ...durableProof, schemaHash: durableHash }) !== canonicalJsonStringify({ ...outcome.proof, schemaHash: outcomeHash })) {
      throw new Error(
        `transaction node "${context.node.id}" holds a completed settlement whose proof is not the proof of the `
        + `write the fresh facts address (${reference}); refusing to relabel a completed external write as the `
        + "consequence of new facts",
      );
    }
    return durable;
  }

  /** A transaction checkpoint never replays across descriptor/impl/schema drift and never re-clicks. */
  function assertNoCheckpointDrift(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    stored: RunCheckpointRecord,
  ): void {
    if (stored.descriptorVersion !== context.descriptor.version
      || stored.contractFingerprint !== context.descriptor.contractFingerprint
      || stored.implFingerprint !== taskImplFingerprint(commitContract)
      || stored.output.schemaHash !== TRANSACTION_OUTCOME_SCHEMA_HASH) {
      throw new Error(
        `transaction node "${context.node.id}" has a stored outcome from a drifted descriptor/impl; `
        + "a transaction checkpoint never replays across contract drift and never re-clicks — resolve the drift first",
      );
    }
  }

  /** Validate and replay this node's existing durable transaction checkpoint. */
  function replayCheckpoint(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    stored: RunCheckpointRecord,
  ): unknown {
    assertNoCheckpointDrift(context, commitContract, stored);
    const outcome = TransactionOutcomeSchema.parse(stored.output.value);
    const completion = commitContract.writeSafety.completion;
    const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
    if ((deps.authority.evidenceSchemaHash?.({ kind: "checkpoint-proof", id: checkpointRecordKey(stored) }, stored, outcome.proof.schemaHash, proofSchemaHash) ?? outcome.proof.schemaHash) !== proofSchemaHash) {
      throw new Error(
        `transaction node "${context.node.id}" stored proof is bound to a different proof schema; refusing to replay`,
      );
    }
    if ((deps.authority.evidenceSchemaHash?.({ kind: "checkpoint-output", id: checkpointRecordKey(stored) }, stored, outcome.output.schemaHash, deriveSchemaHash(commitContract.output, "output")) ?? outcome.output.schemaHash) !== deriveSchemaHash(commitContract.output, "output")) {
      throw new Error(`transaction node "${context.node.id}" stored output is bound to a different output schema; refusing to replay`);
    }
    const proof = completion.proofSchema.parse(outcome.proof.value);
    const output = commitContract.output.parse(outcome.output.value);
    return {
      disposition: outcome.disposition,
      proofSource: outcome.proofSource,
      output: JsonValueSchema.parse(output),
      proof: JsonValueSchema.parse(proof),
    };
  }

  /** Durably park intent then run; intent-first so the click stays blocked even if the run CAS races. */
  async function parkAfterFence(
    context: WriteSequencerContext,
    failure: PostFenceWriteFailure,
    cause: Error = failure,
    deliverCommitEnd?: () => void,
  ): Promise<never> {
    let closeFailure: string | undefined;
    try {
      await deps.sessions.closeAll("parked");
    } catch (error) {
      closeFailure = error instanceof Error ? error.message : "non-Error";
    }
    const now = instant();
    const envelope = context.run.envelope;
    deps.authority.withAuthorityTransaction((repositories) => {
      const intent = repositories.writeIntents.get(failure.writeIntentId);
      const request = {
        writeIntentId: failure.writeIntentId,
        generation: failure.generation,
        expectedVersion: failure.intentVersion,
        code: failure.parkCode,
        message: failure.operatorMessage,
        authorityReason: failure.authorityReason,
        now,
      };
      if (intent?.status === "parked" && intent.recheck !== undefined) {
        repositories.writeIntents.parkRecheck({ ...request, commandId: intent.recheck.commandId });
      } else repositories.writeIntents.parkAttempt(request);
      const current = repositories.runs.get(envelope.runId);
      if (current === undefined) throw new Error(`run ${envelope.runId} disappeared while parking`);
      if (current.lifecycle.state !== "running") {
        throw new Error(
          `run ${envelope.runId} is ${current.lifecycle.state}; the intent is parked but the run cannot `
          + "transition to parked-write from here",
        );
      }
      const applied = deps.lifecycle.workerTransition({
        commandId: lifecycleCommandId("sequencer-transition", { runId: envelope.runId,
          generation: context.claim.claimGeneration, version: current.version }),
        runId: envelope.runId,
        expectedVersion: current.version,
        claim: context.claim,
        lifecycle: {
          state: "parked-write",
          writeIntentId: WriteIntentIdSchema.parse(failure.writeIntentId),
          intentGeneration: failure.generation,
          parkedAt: now,
          code: failure.parkCode,
          message: failure.operatorMessage,
        },
      });
      requireLifecycleApplied(applied);
    });
    deliverCommitEnd?.();
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    if (closeFailure !== undefined) {
      try {
        deps.log.warn("browser close before write park failed", { writeIntentId: failure.writeIntentId, error: closeFailure });
      } catch { reportDiagnosticFailure(context); }
    }
    throw new WriteParkedError({
      writeIntentId: failure.writeIntentId,
      intentGeneration: failure.generation,
      parkCode: failure.parkCode,
      message: failure.message,
      cause,
    });
  }

  async function settleVerified(
    context: WriteSequencerContext,
    intent: CommitSettlementIdentity["intent"],
    proofSource: "normal-output" | "recovery-probe",
    proofValue: JsonValue,
    outputValue: JsonValue,
    deliverCommitEnd?: () => void,
  ) {
    try {
      const commitContract = context.node.commit.uses;
      const built = buildCommittedSettlement({
        descriptor: context.descriptor, nodeId: String(context.node.id), run: context.run, intent,
        commitContract, operator, implFingerprint: taskImplFingerprint(commitContract),
        proofSource, proofValue, outputValue, confirmedAt: instant(), ids: deps.ids,
      });
      if (built.outcome.disposition !== "committed") throw new Error("committed-settlement-disposition-mismatch");
      deps.authority.withAuthorityTransaction(repositories => {
        const runId = context.run.envelope.runId;
        const current = repositories.runs.get(runId);
        if (current === undefined) throw new Error(`run ${runId} disappeared from authority`);
        executeSequencedWriteCommit(deps.authority, {
          run: { runId, expectedVersion: current.version, claim: context.claim },
          checkpoint: built.checkpoint, commit: built.commit,
        }, { kind: "advance-running", claim: context.claim, claimedAt: claimedAtFor(context), port: deps.lifecycle }, deps.hooks);
      });
      deliverCommitEnd?.();
      await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
      return built.outcome;
    } catch (error) {
      throw new PostFenceWriteFailure({
        writeIntentId: intent.writeIntentId,
        generation: intent.generation,
        intentVersion: intent.version,
        parkCode: "unknown",
        message: `the save was proven but its settlement did not commit: ${failureMessage(error)}`,
        operatorMessage: "The save was proven but could not be recorded; check again to confirm it",
        authorityReason: authorityReason(context.run, "post-fence-session-exception", "settlement", authorityExceptionDetail(error)),
        cause: error,
      });
    }
  }

  /** Beat ⑥ — capture/verify: every completion arm parses through its proofSchema. */
  async function captureProof(input: Readonly<{
    context: WriteSequencerContext;
    signal: AbortSignal;
    commitContract: AnyCommitTaskContract;
    commitInput: unknown;
    driver: BrowserDriver;
    rawCommitOutput: unknown;
    captureScreenshot: () => Promise<void>;
    intent: AttemptingIntent;
  }>): Promise<{ proofValue: JsonValue; outputValue: JsonValue }> {
    const { commitContract, intent } = input;
    const completion = commitContract.writeSafety.completion;
    const postFence = (
      parkCode: WriteIntentParkCode,
      message: string,
      authorityCode: WriteAuthorityReasonCode,
      evidenceKind: WriteAuthorityReason["evidence"]["kind"],
      evidence: unknown,
      cause?: unknown,
    ): PostFenceWriteFailure =>
      new PostFenceWriteFailure({
        writeIntentId: intent.writeIntentId,
        generation: intent.generation,
        intentVersion: intent.version,
        parkCode,
        message,
        authorityReason: authorityReason(input.context.run, authorityCode, evidenceKind, evidence),
        ...(cause === undefined ? {} : { cause }),
      });

    let outputValue: JsonValue;
    try {
      outputValue = JsonValueSchema.parse(commitContract.output.parse(input.rawCommitOutput));
    } catch (error) {
      throw postFence(
        "unknown",
        `${commitContract.id} clicked, but its output does not parse; the landing state is unknown`,
        "commit-output-schema-failure",
        "exception",
        error,
        error,
      );
    }

    const callbackProof = (): JsonValue => {
      try {
        const raw: unknown = Reflect.apply(completion.proofFromOutput, undefined, [outputValue]);
        return JsonValueSchema.parse(completion.proofSchema.parse(raw));
      } catch (error) {
        throw postFence(
          "unknown",
          `${commitContract.id} clicked, but its receipt fails the proof schema — refusing to report success`,
          "commit-receipt-proof-schema-failure",
          "exception",
          error,
          error,
        );
      }
    };
    if (completion.kind === "receipt") return { proofValue: callbackProof(), outputValue };

    if (completion.kind === "upload-verify" && completion.unverifiableByPage !== undefined) {
      throw postFence(
        "operator-required",
        `${commitContract.id} clicked; this target is reviewed unverifiable-by-page `
        + `(${completion.unverifiableByPage.reason}) and always parks for manual confirmation`,
        "manual-confirmation-required",
        "authority-row",
        { reason: completion.unverifiableByPage.reason },
      );
    }

    let verdict: z.output<ReturnType<typeof probeVerdictSchema>>;
    let verifyStep: ReturnType<typeof bufferTaskStep> | undefined;
    try {
      const verifyTask = requireTask(completion.verify.taskId, `${completion.kind} verifier`);
      const verifyInput: unknown = verifyTask.contract.input.parse(input.commitInput);
      const step = bufferTaskStep(input.context, "verify");
      verifyStep = step;
      const { raw } = await invokeBoundedTask(
        deps,
        completion.verify.taskId,
        input.signal,
        (innerSignal, recordData) => {
          const run = RunnableTaskSchema.parse(verifyTask.impl.run);
          return run({
            input: verifyInput,
            ctx: { ...taskCtx(completion.verify.taskId, innerSignal, recordData, step.log), driver: input.driver },
          });
        },
        batch => step.observe(completion.verify.taskId, batch),
      );
      await input.captureScreenshot();
      verdict = probeVerdictSchema(completion.proofSchema).parse(verifyTask.contract.output.parse(raw));
    } catch (error) {
      const preserved = verifyStep === undefined ? error : preserveTaskFailure(input.context, "verify", error, verifyStep.finish);
      throw postFence(
        "unknown",
        `${completion.verify.taskId} could not set up or verify the landing state after the click`,
        "post-click-verifier-exception",
        "exception",
        preserved,
        preserved,
      );
    }
    verifyStep.finish("done");
    if (verdict.state !== "present") {
      const parkCode: WriteIntentParkCode = verdict.state === "ambiguous" ? "ambiguous" : "unknown";
      throw postFence(
        parkCode,
        `${commitContract.id} clicked, but ${completion.verify.taskId} reports ${verdict.state}; `
        + "the landing state is indeterminate and needs the operator",
        verdict.state === "absent"
          ? "post-click-verifier-absent"
          : verdict.state === "ambiguous"
            ? "post-click-verifier-ambiguous"
            : "post-click-verifier-unknown",
        "probe",
        verdict,
      );
    }
    const claimedProof = callbackProof();
    try {
      const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
      const proof = completion.proofSchema.parse(proofRaw);
      const proofValue = JsonValueSchema.parse(proof);
      const identity = (value: JsonValue): string => canonicalJsonStringify(completion.effectIdentity === undefined
        ? value : Reflect.apply(completion.effectIdentity, undefined, [value]));
      if (identity(claimedProof) !== identity(proofValue)) {
        throw postFence("unknown", `${commitContract.id} callback and verifier receipts disagree`,
          "post-click-verifier-unknown", "proof", { callback: claimedProof, verifier: proofValue });
      }
      const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
      return { proofValue, outputValue: JsonValueSchema.parse(commitContract.output.parse(outputRaw)) };
    } catch (error) {
      if (error instanceof PostFenceWriteFailure) throw error;
      throw postFence(
        "unknown",
        `${commitContract.id} verify read returned present, but its proof or reconstructed output failed validation`,
        "post-click-present-proof-schema-failure",
        "exception",
        error,
        error,
      );
    }
  }


  async function recoverOwnIntent(
    context: WriteSequencerContext,
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    intent: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>,
    recheckKeyDigest?: string,
    absenceOperator?: ActorId,
  ) {
    const recheck = intent.status === "parked" ? intent.recheck : undefined;
    let verdict: RuntimeProbeVerdict;
    let probeCompletedAt: number;
    try {
      if (recheckKeyDigest !== undefined && recheckKeyDigest !== intent.idempotencyKeyDigest) throw new Error("parked-write-recheck-target-drift");
      verdict = await runLiveProbe(context, commitContract, commitInput, "probe", absenceOperator === undefined ? recheck : undefined);
      probeCompletedAt = deps.clock.monotonicMs();
    } catch (error) {
      const failure = new PostFenceWriteFailure({
        writeIntentId: intent.writeIntentId,
        generation: intent.generation,
        intentVersion: intent.version,
        parkCode: "unknown",
        message: `recovery probe for ${commitContract.id} failed; the target state remains unknown`,
        authorityReason: authorityReason(context.run, "inline-recovery-probe-exception", "exception", error),
        cause: error,
      });
      return parkAfterFence(context, failure);
    }
    const completion = commitContract.writeSafety.completion;
    if (verdict.state === "present") {
      let proofValue: JsonValue;
      let outputValue: JsonValue;
      try {
        const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
        const proof = completion.proofSchema.parse(proofRaw);
        const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
        proofValue = JsonValueSchema.parse(proof);
        outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
      } catch (error) {
        const failure = new PostFenceWriteFailure({
          writeIntentId: intent.writeIntentId,
          generation: intent.generation,
          intentVersion: intent.version,
          parkCode: "present-proof-invalid",
          message: `recovery probe for ${commitContract.id} found the write present, but its proof cannot be `
            + "validated; a present we cannot validate is indeterminate, not done",
          authorityReason: authorityReason(context.run, "inline-recovery-present-proof-schema-failure", "exception", error),
          cause: error,
        });
        return parkAfterFence(context, failure);
      }
      if (!isFreshOccurrenceProof(intent, context.run.envelope, {
        schemaHash: deriveSchemaHash(completion.proofSchema, "output"), value: proofValue,
      })) {
        const failure = new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId, generation: intent.generation,
          intentVersion: intent.version, parkCode: "unknown", message: "Earlier receipt cannot settle the new write occurrence",
          authorityReason: authorityReason(context.run, "recovery-probe-unknown", "proof", proofValue) });
        return parkAfterFence(context, failure);
      }
      try {
        const settled = await settleVerified(context, intent, "recovery-probe", proofValue, outputValue);
        return { disposition: "committed" as const, proofSource: "recovery-probe", output: settled.output.value, proof: settled.proof.value };
      } catch (error) {
        if (error instanceof PostFenceWriteFailure) return parkAfterFence(context, error);
        throw error;
      }
    }
    if (verdict.state === "absent" && intent.status === "parked" && recheck !== undefined && absenceOperator !== undefined) {
      context.signal.throwIfAborted();
      const resolvedAt = instant();
      if (context.run.envelope.buildId === currentBuildId() && isFreshParkedWriteAbsence(intent, verdict.evidence, resolvedAt)) {
        try {
          const resolved = deps.authority.settleResolvedParkedAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
            expectedIntentVersion: intent.version, claim: context.claim,
            settlement: { state: "operator-confirmed-absent", writeIntentId: intent.writeIntentId, generation: intent.generation,
              operator: absenceOperator, confirmedAt: resolvedAt, evidence: verdict.evidence },
            resolution: { commandId: recheck.commandId, auditId: recheck.auditId, expectedRunVersion: recheck.expectedRunVersion,
              writeIntentId: intent.writeIntentId, writeAttemptId: intent.currentAttemptId, generation: intent.generation,
              bindingProofDigest: intent.bindingProofDigest, idempotencyKeyDigest: intent.idempotencyKeyDigest,
              runId: intent.runId, runAttempt: intent.runAttempt, decision: "absent", resolvedAt } });
          if (resolved.status !== "retryable") throw new Error("parked-write-absence-settlement-required");
          await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
          return { disposition: "retry-after-read" as const, intent: resolved, probeCompletedAt };
        } catch (error) {
          return parkAfterFence(context, new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId, generation: intent.generation,
            intentVersion: intent.version, parkCode: "unknown", message: "The read found the write absent, but Relay could not record the result",
            authorityReason: authorityReason(context.run, "negative-settlement-inconsistent-evidence", "settlement", authorityExceptionDetail(error)),
            cause: error }));
        }
      }
    }

    const parkCode: WriteIntentParkCode = verdict.state === "ambiguous" ? "ambiguous" : "unknown";
    const failure = new PostFenceWriteFailure({
      writeIntentId: intent.writeIntentId,
      generation: intent.generation,
      intentVersion: intent.version,
      parkCode,
      message: `recovery probe for ${commitContract.id} reports ${verdict.state} for `
        + `${idempotencyKeyDigestReference(intent.idempotencyKeyDigest, hasProtectedTransactionInput(context.run))}; `
        + (absenceOperator === undefined ? "the write remains parked" : "the read did not authorize another attempt"),
      authorityReason: authorityReason(context.run,
        verdict.state === "absent"
          ? "inline-recovery-absent"
          : verdict.state === "ambiguous"
            ? "inline-recovery-ambiguous"
            : "inline-recovery-unknown",
        "probe",
        verdict,
      ),
    });
    return parkAfterFence(context, failure);
  }

  function claimedAtFor(context: WriteSequencerContext): string {
    const lifecycle = context.run.lifecycle;
    if (!("claimedAt" in lifecycle)) throw new Error("sequencer context has no original claim");
    return lifecycle.claimedAt;
  }

  function refuseRequestedCancellation(context: WriteSequencerContext): void {
    const current = deps.authority.authority.runs.get(context.run.envelope.runId);
    if (current === undefined) throw new Error("run disappeared before write fence");
    if (current.cancelRequested === true) throw new Error("run cancellation requested before write fence");
  }

  // Earlier permanent-key material cannot reinterpret immutable intents; refuse before probing or browser effects.
  function refuseRetiredPermanentKeys(
    commitContract: AnyCommitTaskContract,
    commitInput: unknown,
    system: z.output<typeof BrowserSystemIdSchema>,
    currentKey: string,
    protectedTransaction: boolean,
  ): void {
    const retired = commitContract.writeSafety.idempotency.retiredKeys;
    if (retired === undefined) return;
    const seen = new Set<string>([currentKey]);
    for (const entry of retired) {
      const raw: unknown = Reflect.apply(entry.key, undefined, [commitInput]);
      const key = IdempotencyKeySchema.parse(raw);
      if (seen.has(key)) {
        throw new Error(
          `${commitContract.id} declares duplicate current/retired permanent key material; refusing an ambiguous permanent-key policy`,
        );
      }
      seen.add(key);
      const intent = deps.authority.authority.writeIntents.findByPermanentKey(system, key);
      if (intent === undefined) continue;
      const digest = deriveIdempotencyKeyDigest(system, key);
      throw new Error(
        `${commitContract.id} found immutable retired-key intent ${intent.writeIntentId} (${intent.status}) for `
        + `${idempotencyKeyDigestReference(digest, protectedTransaction)}; ${entry.reason}. Refusing before any probe, browser, fence, or click`,
      );
    }
  }

  async function executeTransaction(context: WriteSequencerContext): Promise<unknown> {
    refuseRequestedCancellation(context);
    const run = RunRecordSchema.parse(context.run);
    const node: TransactionRuntimeNode = context.node;
    const commitContract = node.commit.uses;
    const prepareContract = node.prepare.uses;
    const envelope = run.envelope;

    if (context.dryRun) {
      throw new TaskError(
        commitContract.id,
        "capability-unavailable",
        `transaction node "${node.id}" was asked for a dry run, and this is the arm that FENCES AND `
        + "CLICKS; the sequencer never substitutes a real write for a preview. The interpreter's "
        + "preview arm calls executeDryRun (zero intent, zero fence, zero commit). Reaching "
        + "here with dryRun means a caller routed a preview into the commit path.",
      );
    }
    // Check the durable dry-run envelope independently of caller context before any fence or click.
    if (envelope.dryRun) {
      throw new TaskError(commitContract.id, "capability-unavailable",
        `run ${envelope.runId} was enqueued as a dry run; transaction node "${node.id}" refuses to fence or `
        + "click a real external write for it, whatever the caller passed — use executeDryRun");
    }

    if (context.previewBinding !== undefined || context.scope.dryRun !== undefined) {
      throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Dry-run samples cannot authorize a real submission.");
    }

    /* stable commit input + key BEFORE any replay, probe or browser (ref workflow-model ) */
    const commitInput: unknown = commitContract.input.parse(node.commit.bind(context.scope));
    const prepareInput: unknown = prepareContract.input.parse(node.prepare.bind(context.scope));
    if (containsDryRunSample(commitInput) || containsDryRunSample(prepareInput)) {
      throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_REFUSED", "Dry-run samples cannot authorize a real submission.");
    }
    const storedCheckpoint = readRunCheckpoint(deps.authority.authority, envelope, String(node.id));
    const sourceBound = envelope.continuation !== undefined && storedCheckpoint !== undefined && storedCheckpoint.runId !== envelope.runId
      ? undefined : envelope.sourceBound;
    const replaysCommittedOutcome = storedCheckpoint !== undefined && (sourceBound === undefined || storedCheckpoint.runId === envelope.runId);
    const recheck = requestedParkedWriteRecheck(deps.authority.authority, run, node);
    const absenceOperator = recheck?.command.type === "resolve-write-absent" ? recheck.command.requestedBy : undefined;
    const payPathRecheck = commitContract.id === "ucpath/submit-paypath-work-study" && recheck?.command.type === "recheck-write";
    if (!payPathRecheck && absenceOperator === undefined && !replaysCommittedOutcome && envelope.buildId !== currentBuildId()) {
      throw new TaskError(commitContract.id, "WRITE_BUILD_CHANGED",
        "Relay was updated after this run was approved. Retry the run to approve its write under this version.");
    }
    const system = systemOf(commitContract.id);
    const keyRaw: unknown = Reflect.apply(commitContract.writeSafety.idempotency.key, undefined, [commitInput]);
    const naturalKey = IdempotencyKeySchema.parse(keyRaw);
    const businessKeyDigest = deriveIdempotencyKeyDigest(system, naturalKey);
    const repeatBindings = sourceBound?.protectedBindings ?? retainedRunProtectedBindings(run);
    const consent = sourceBound?.warnings.filter((warning) => warning.nodeId === node.id
      && warning.taskId === commitContract.id && warning.system === system && warning.businessKeyDigest === businessKeyDigest);
    const occurrence = sourceBound === undefined || consent === undefined || consent.length === 0 ? undefined
      : RepeatOccurrenceSchema.parse({ ...consent[0], confirmationCommandId: sourceBound.confirmationCommandId,
        sourceRunId: sourceBound.source.runId, sourceVersion: sourceBound.source.expectedVersion,
        warningDigest: sourceBound.warningDigest,
        ...(repeatBindings.length === 0 ? {} : { protectedBindings: repeatBindings }),
        baselineEvidence: consent.map(({ writeIntentId, evidenceDigest }) => ({ writeIntentId, evidenceDigest })) });
    if (occurrence !== undefined && sourceBound?.acknowledgment !== sourceBound?.warningDigest) {
      throw new Error("confirmation-required: repeat acknowledgment is missing or stale");
    }
    const key = occurrence === undefined ? naturalKey
      : IdempotencyKeySchema.parse(repeatOccurrenceKey(businessKeyDigest, occurrence.confirmationCommandId, String(node.id)));
    const keyDigest = deriveIdempotencyKeyDigest(system, key);
    if (recheck !== undefined && (payPathRecheck || recheck.intent.idempotencyKeyDigest !== keyDigest)) {
      return await recoverOwnIntent(context, commitContract, commitInput, recheck.intent, keyDigest);
    }
    const siblings = deps.authority.authority.writeIntents.listByBusinessKey(system, businessKeyDigest);
    if (siblings.some((intent) => intent.idempotencyKey !== key && (intent.status !== "committed" && intent.status !== "observed-present"))) {
      throw new Error("business key has an unresolved write occurrence");
    }
    if (sourceBound !== undefined) {
      for (const intent of siblings) {
        if (intent.idempotencyKey === key && "runId" in intent && intent.runId === envelope.runId) continue;
        if (intent.status !== "committed" && intent.status !== "observed-present") continue;
        if (!consent?.some((warning) => warning.writeIntentId === intent.writeIntentId
          && warning.evidenceDigest === repeatEvidenceDigest(intent, repeatBindings))) {
          throw new Error("confirmation-required: fresh transaction facts require renewed warning acknowledgment");
        }
      }
    }


    if (replaysCommittedOutcome) {
      const intent = intentMatchingCheckpoint(context, commitContract, storedCheckpoint, system, key, keyDigest);
      if (storedCheckpoint.runId !== envelope.runId && requiresI9ReuseProof(commitContract.id)) {
        await requireFreshI9ReuseProof(context, commitContract, commitInput, intent);
      }
      if (storedCheckpoint.runId !== envelope.runId && envelope.continuation === undefined && envelope.retryOf === undefined) {
        await requireHistoricalContactPresent(context, commitContract, commitInput, intent);
      }
      return replayCheckpoint(context, commitContract, storedCheckpoint);
    }
    refuseRetiredPermanentKeys(commitContract, commitInput, system, naturalKey, hasProtectedTransactionInput(context.run));

    /* beat ① — durable permanent-key lookup, regardless of status/origin */
    let durable = deps.authority.authority.writeIntents.findByPermanentKey(system, key);
    let resolvedProbeAt: number | undefined;
    if (recheck !== undefined) {
      if (durable?.status !== "parked" || durable.writeIntentId !== recheck.intent.writeIntentId || durable.version !== recheck.intent.version) {
        throw new Error("parked-write-recheck-intent-changed");
      }
      const recovery = await recoverOwnIntent(context, commitContract, commitInput, durable, keyDigest, absenceOperator);
      if (recovery.disposition !== "retry-after-read") return recovery;
      durable = recovery.intent;
      resolvedProbeAt = recovery.probeCompletedAt;
    }
    const decision = decideDurableIntent(durable, { runId: envelope.runId, runAttempt: envelope.attempt });
    if (decision.kind === "reuse") {
      return reuseDurableIntent(context, commitContract, commitInput, decision.record);
    }
    if (decision.kind === "recover-own") {
      return await recoverOwnIntent(context, commitContract, commitInput, decision.record);
    }
    if (decision.kind === "refuse-foreign") {
      const existing = decision.record;
      throw new Error(
        `another run (${existing.runId} attempt ${String(existing.runAttempt)}) is mid-submit for `
        + `${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} — refusing to double-fence`,
      );
    }
    if (decision.kind === "refuse-parked") {
      const existing = decision.record;
      throw new Error(
        `write intent ${existing.writeIntentId} for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} is parked (`
        + `${existing.parkedCode}); stored detail is retained only in authority. `
        + "only the typed operator resolutions may release it",
      );
    }
    // A retryable intent CASes the next generation with a fresh proof.
    const generation = decision.generation;
    const refenceExpectedVersion = decision.expectedVersion;

    /* beat ① — the policy-controlled live probe on a separate read lease */
    const mustProbe = sourceBound !== undefined || node.probePolicy === "always"
      || durable !== undefined
      || envelope.attempt > 1;
    if (mustProbe && resolvedProbeAt === undefined) {
      const verdict = await readPrewriteProbe(context, commitContract, commitInput, keyDigest, businessKeyDigest);
      if (verdict.state === "present" && occurrence !== undefined) {
        const completion = commitContract.writeSafety.completion;
        const proof = completion.proofSchema.parse(Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]));
        const evidenceDigest = repeatProofDigest({ schemaHash: deriveSchemaHash(completion.proofSchema, "output"),
          value: JsonValueSchema.parse(proof) }, repeatBindings);
        if (!consent?.some((warning) => warning.evidenceDigest === evidenceDigest)) {
          throw new Error("confirmation-required: live completion evidence changed");
        }
      } else if (verdict.state === "present") {
        if (sourceBound !== undefined) throw new Error("confirmation-required: a newly discovered completed transaction requires acknowledgment");
        if (durable !== undefined) {
          throw new Error(
            `live probe found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} present, but its permanent intent `
            + `${durable.writeIntentId} is `
            + `${durable.status}; a settled-absent key that now reads present needs the operator, not a guess`,
          );
        }
        const completion = commitContract.writeSafety.completion;
        const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
        const proof = completion.proofSchema.parse(proofRaw);
        const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
        const outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
        const now = instant();
        const observedPresentRecord = WriteIntentRecordSchema.parse({
          writeIntentId: deps.ids.uuid(),
          workflowId: context.descriptor.id,
          itemId: envelope.itemId,
          taskId: commitContract.id,
          system,
          idempotencyKey: key,
          idempotencyKeyDigest: keyDigest,
          generation: 1,
          status: "observed-present",
          observedProof: {
            schemaHash: deriveSchemaHash(completion.proofSchema, "output"),
            value: JsonValueSchema.parse(proof),
          },
          observedAt: now,
          version: 1,
          createdAt: now,
          updatedAt: now,
        });
        return settleAlreadyPresent({
          context,
          commitContract,
          proofSource: "live-probe",
          proofValue: JsonValueSchema.parse(proof),
          outputValue,
          recordObservedPresent: observedPresentRecord,
        });
      }
    }
    const probeDeadline = (resolvedProbeAt ?? deps.clock.monotonicMs()) + node.probeToFenceMaxMs;
    const assertProbeFresh = (): void => {
      if (deps.clock.monotonicMs() >= probeDeadline) {
        throw new StagedPageDiscardedError(
          `transaction "${node.id}" exceeded its ${String(node.probeToFenceMaxMs)}ms probe-to-fence budget; `
          + "the staged page is discarded and nothing was clicked",
        );
      }
    };

    /* beats ② – ⑥ under ONE uninterrupted exclusive transaction lease */
    const commitTask = requireTask(commitContract.id, "commit");
    const prepareTask = requireTask(prepareContract.id, "prepare");
    if (commitTask.contract !== commitContract || prepareTask.contract !== prepareContract) {
      throw new Error(
        `store tasks for transaction "${node.id}" bind different contract objects than the descriptor imports`,
      );
    }
    const need = commitTask.impl.sessions[0];
    if (need === undefined || need.access !== "transaction") {
      throw new Error(`${commitContract.id} does not declare a transaction session need`);
    }
    const instance = resolvedInstanceFor(context, need.system);
    const trace = TraceIdSchema.parse(envelope.traceId);
    const afterPrepareSpanPath = `${trace}/${String(node.id)}/prepare`;

    let retainedIntent: AttemptingIntent | undefined;
    let commitEnd: ExecutorSpanEvent | undefined;
    const deliverCommitEnd = () => {
      if (commitEnd === undefined) return;
      try { deps.emitter.emit(commitEnd); }
      catch { reportDiagnosticFailure(context); }
    };
    const commitInLease: TransactionDriverOperation<unknown> = (driver, ownership, captureScreenshot) => {
      const performCommitAndVerify = async () => {
        const leaseId = deps.ids.uuid();

        /* beat ② — prepare stages the page; output is preview data only */
        const prepareStep = bufferTaskStep(context, "prepare");
        let prepareOutput: unknown;
        try {
          const { raw } = await invokeBoundedTask(
            deps,
            prepareContract.id,
            ownership.signal,
            (innerSignal, recordData) => {
              const runImpl = RunnableTaskSchema.parse(prepareTask.impl.run);
              return runImpl({
                input: prepareInput,
                ctx: { ...taskCtx(prepareContract.id, innerSignal, recordData, prepareStep.log), driver,
                  captureScreenshot: () => captureScreenshot("step") },
              });
            },
            batch => prepareStep.observe(prepareContract.id, batch),
          );
          await captureScreenshot("step");
          prepareOutput = prepareContract.output.parse(raw);
        } catch (error) {
          throw preserveTaskFailure(context, "prepare", error, prepareStep.finish);
        }
        prepareStep.finish("done");
        const stagedPageState = stagedPageStateOf(prepareOutput, prepareContract);

        /* beat ③ — kernel-owned fresh binding proof on this exact page */
        const bindingProof = await buildBindingProof({
          driver,
          subject: commitContract.subject,
          commitContract,
          commitInput,
          context,
          leaseId,
          stagedPageState,
          afterPrepareSpanPath,
        });
        const bindingProofDigest = FingerprintSchema.parse(deriveWriteBindingProofDigest(bindingProof));

        await captureScreenshot("before-submit");

        /* beat ④ — probe→fence budget, then the durable CAS before any click */
        assertProbeFresh();
        // Buffer fallible span and data sinks until the commit callback settles; none may interrupt fence-to-click.
        const fencedAt = instant();
        const deferredFenceEvent = ExecutorSpanEventSchema.parse({
          t: "transaction.fenced",
          ts: fencedAt,
          workflow: context.descriptor.id,
          runId: envelope.runId,
          attempt: envelope.attempt,
          traceId: trace,
          spanPath: transactionTaskSpanPath(context, "commit"),
          parentSpanPath: trace,
          node: String(node.id),
          taskId: commitContract.id,
        });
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
        const recordCommitFinish = startTaskStep(context, "commit");
        let fencedRecord: WriteIntentRecord;
        const lost: { refusal?: RunLifecycleRefusedError } = {};
        try {
          // A failed log channel may still settle authority, but cannot admit a new external click.
          if (deps.flushDiagnostics !== undefined) await deps.flushDiagnostics();
          if (ownership.signal.aborted) {
            throw ownership.signal.reason instanceof Error
              ? ownership.signal.reason
              : new Error(`${commitContract.id} was cancelled before its write fence`);
          }
          refuseRequestedCancellation(context);
          const resolution = deps.authority.withAuthorityTransaction(({ writeIntents }) => {
            const fence = { intent: intentRecord, attempt: attemptRecord, claim: context.claim };
            const result = refenceExpectedVersion === undefined
              ? writeIntents.fenceAttempt(fence)
              : writeIntents.refenceRetryable({ ...fence, expectedVersion: refenceExpectedVersion });
            if (result.state === "refused" && result.refusal.reason === "lost") {
              // A lost owner fenced nothing: unwind as the owner check's refusal, so the transaction does no commit-side work.
              lost.refusal = new RunLifecycleRefusedError(result);
              throw new WorkerControlRefusal("worker-execution-lost");
            }
            assertProbeFresh();
            return result;
          });
          if (resolution.state === "refused") throw new RunLifecycleRefusedError(resolution);
          if (resolution.state === "existing") throw new FenceLostRaceError(resolution.intent);
          if (resolution.state !== "fenced") {
            throw new Error(
              `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} reported ${resolution.state}; refusing to click`,
            );
          }
          fencedRecord = resolution.intent;
        } catch (error) {
          if (lost.refusal !== undefined) throw lost.refusal;
          throw preserveTaskFailure(context, "commit", error, outcome => {
            const end = recordCommitFinish(outcome);
            try { deps.emitter.emit(end); } catch { reportDiagnosticFailure(context); }
          });
        }
        if (fencedRecord.status !== "attempting") {
          // Keep corrupt fence-result checks outside the pre-fence catch; no emitter may run after a claimed fence.
          commitEnd = recordCommitFinish("failed");
          throw new PostFenceWriteFailure({
            writeIntentId: fencedRecord.writeIntentId,
            generation: fencedRecord.generation,
            intentVersion: fencedRecord.version,
            parkCode: "unknown",
            message: `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} returned ${fencedRecord.status}, `
              + "not attempting; refusing to click",
            authorityReason: authorityReason(context.run,
              "write-fence-state-invalid",
              "fence",
              { state: fencedRecord.status, writeIntentId: fencedRecord.writeIntentId },
            ),
          });
        }
        const fenced: AttemptingIntent = fencedRecord;
        retainedIntent = fenced;

        /* beat ⑤ — the external commit under the minted capability */
        const bufferedCommitObservations: BoundedTaskRecordBatch[] = [];
        const bufferedCommitLogs: BufferedTaskLog[] = [];
        const commitLog = bufferTaskLog(entry => bufferedCommitLogs.push(entry));
        let commitSettlement:
          | Readonly<{ state: "done"; raw: unknown }>
          | Readonly<{ state: "failed"; error: unknown }>;
        let commitInvocation: BoundedTaskInvocation;
        try {
          ownership.retainAfterFence();
          const capability = mintMutationCapability(fenced.generation, fenced.bindingProofDigest, () => probeDeadline - deps.clock.monotonicMs());
          commitInvocation = beginBoundedTask(
            deps,
            commitContract.id,
            ownership.signal,
            (innerSignal, recordData) => {
              const runImpl = RunnableTaskSchema.parse(commitTask.impl.run);
              assertProbeFresh();
              return runImpl({
                input: commitInput,
                ctx: { ...taskCtx(commitContract.id, innerSignal, recordData, commitLog), driver, mutation: capability },
              });
            },
            (batch) => bufferedCommitObservations.push(batch),
          );
        } catch (error) {
          commitEnd = recordCommitFinish("failed");
          throw error;
        }
        try {
          const { raw } = await commitInvocation.bounded;
          commitSettlement = { state: "done", raw };
        } catch (boundedFailure) {
          // Cancellation cannot prove a fenced callback stopped; retain intent and lease until it settles or crash recovery takes custody.
          const operationSettlement = await commitInvocation.settlement;
          const failure = operationSettlement.state === "rejected"
            && operationSettlement.error !== boundedFailure
            ? aggregateSecondaryFailure(
              operationSettlement.error,
              boundedFailure,
              `${commitContract.id} task failed after its bounded invocation also failed`,
            )
            : boundedFailure;
          commitSettlement = { state: "failed", error: failure };
        }

        commitEnd = recordCommitFinish(commitSettlement.state);
        let captureFailure: Readonly<{ error: unknown }> | undefined;
        try { await captureScreenshot("after-submit"); }
        catch (error) { captureFailure = { error }; reportDiagnosticFailure(context); }
        let emissionFailure: Readonly<{ error: unknown }> | undefined;
        try {
          // Flush fallible observations only after commit callback settlement so recording cannot strand a fenced-but-unclicked write.
          for (const entry of bufferedCommitLogs) deps.log[entry.level](entry.message, entry.fields);
          deps.emitter.emit(deferredFenceEvent);
          for (const batch of bufferedCommitObservations) {
            deps.emitter.emit(observedBatchEvent(context, "commit", commitContract.id, batch));
          }
        } catch (error) {
          emissionFailure = { error };
        }

        const postFenceTaskFailure = (
          detail: string,
          reasonCode: WriteAuthorityReasonCode,
          cause: unknown,
        ): PostFenceWriteFailure =>
          // The click may or may not have fired: post-fence uncertainty parks.
          new PostFenceWriteFailure({
            writeIntentId: fenced.writeIntentId,
            generation: fenced.generation,
            intentVersion: fenced.version,
            parkCode: "unknown",
            message: `${detail}; whether the external write landed is unknown: ${failureMessage(cause)}`,
            operatorMessage: `${detail}; whether the external write landed is unknown`,
            authorityReason: authorityReason(context.run, reasonCode, "exception", cause),
            cause,
          });
        if (commitSettlement.state === "failed" && emissionFailure !== undefined) {
          const combined = aggregateSecondaryFailure(
            commitSettlement.error,
            emissionFailure.error,
            `${commitContract.id} task and post-settlement observation emission both failed`,
          );
          throw postFenceTaskFailure(
            `${commitContract.id} threw after the fence and its observation writer also failed`,
            "post-fence-commit-and-observation-exception",
            combined,
          );
        }
        if (commitSettlement.state === "failed") {
          throw postFenceTaskFailure(
            `${commitContract.id} threw after the fence`,
            containsSchemaFailure(commitSettlement.error)
              ? "commit-output-schema-failure"
              : "post-fence-commit-exception",
            commitSettlement.error,
          );
        }
        const rawCommitOutput = commitSettlement.raw;

        /* beat ⑥ — capture/verify on the retained transaction page */
        const captured = await runMandatorySavedVerification({
          ...(emissionFailure === undefined ? {} : { diagnosticFailure: emissionFailure.error }),
          diagnosticIsProgramFailure: containsSchemaFailure,
          reportDeliveryFailure: () => reportDiagnosticFailure(context),
          verifySavedEffect: () => captureProof({ context, signal: ownership.signal, commitContract, commitInput, driver,
            rawCommitOutput, captureScreenshot: () => captureScreenshot("step"), intent: fenced }),
          onProgramFailure: error => { throw postFenceTaskFailure(
            `${commitContract.id} post-settlement observation failed schema validation after saved-effect verification`,
            "post-fence-commit-and-observation-exception",
            error,
          ); },
        });
        if (captureFailure !== undefined) {
          throw postFenceTaskFailure(
            `${commitContract.id} required post-submit screenshot failed after saved-effect verification`,
            "post-fence-session-exception",
            captureFailure.error,
          );
        }
        if (!isFreshOccurrenceProof(fenced, envelope, {
          schemaHash: deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output"), value: captured.proofValue,
        })) {
          throw new PostFenceWriteFailure({ writeIntentId: fenced.writeIntentId, generation: fenced.generation,
            intentVersion: fenced.version, parkCode: "unknown", message: "new occurrence has only its earlier receipt; completion is unknown",
            authorityReason: authorityReason(context.run, "post-click-verifier-unknown", "proof", captured.proofValue) });
        }
        if (commitContract.writeSafety.completion.kind !== "receipt") {
          try { context.onSavedEffectVerified?.({ proofDigest: sha256Hex(canonicalJsonStringify(captured.proofValue)) }); }
          catch { reportDiagnosticFailure(context); }
        }
        return { state: "new" as const, proof: { intent: fenced, ...captured } };
      };
      return completeProtectedWrite({
        performCommitAndVerify,
        settleVerified: async proof => {
          const settled = await settleVerified(context, proof.intent, "normal-output", proof.proofValue, proof.outputValue, deliverCommitEnd);
          // A later lease cleanup failure cannot park a durably committed Save.
          retainedIntent = undefined;
          return settled;
        },
        onSettled: (settled, proof) => context.onDurableCommit?.({
          writeIntentId: proof.intent.writeIntentId,
          confirmedAt: settled.confirmedAt,
          proofDigest: sha256Hex(canonicalJsonStringify(settled.proof.value)),
        }),
        reportDeliveryFailure: () => reportDiagnosticFailure(context),
        projectSettled: settled => ({ disposition: "committed" as const, proofSource: "normal-output" as const,
          output: settled.output.value, proof: settled.proof.value }),
      });
    };
    try {
      return await deps.sessions.withTransactionDriver(need, instance, context.signal, commitInLease,
        { taskId: commitContract.id, nodeId: String(node.id), attempt: envelope.attempt,
          log: { warn(message, fields) { (context.captureLog ?? deps.log).warn(message, { ...fields,
            ...(retainedIntent === undefined ? {} : { writeIntentId: retainedIntent.writeIntentId,
              writeAttemptId: retainedIntent.currentAttemptId, generation: retainedIntent.generation }),
          }); } },
        },
      );
    } catch (error) {
      // Before the fence nothing is retained, so a lost owner leaves; after it, recovery keeps its path.
      if (retainedIntent === undefined) rethrowIfOwnerLost(error);
      if (error instanceof PostFenceWriteFailure) {
        return parkAfterFence(context, error, error, deliverCommitEnd);
      }
      if (error instanceof AggregateError && error.cause instanceof PostFenceWriteFailure
        && error.cause.authorityReason.evidence.kind === "settlement") {
        return parkAfterFence(context, error.cause, error, deliverCommitEnd);
      }
      if (retainedIntent !== undefined) {
        const failure = new PostFenceWriteFailure({
          writeIntentId: retainedIntent.writeIntentId,
          generation: retainedIntent.generation,
          intentVersion: retainedIntent.version,
          parkCode: "unknown",
          message: `${commitContract.id} transaction lease failed after the fence; whether the external write landed `
            + `is unknown: ${failureMessage(error)}`,
          operatorMessage: `${commitContract.id} transaction lease failed after the fence; whether the external write landed is unknown`,
          authorityReason: authorityReason(context.run, "post-fence-session-exception", "session", authorityExceptionDetail(error)),
          cause: error,
        });
        return parkAfterFence(context, failure, failure, deliverCommitEnd);
      }
      if (error instanceof FenceLostRaceError) {
        // The staged page is already poison-closed. Route the race winner:
        // committed / observed-present reuses its proof; anything else refuses.
        const winner = error.existing;
        if (winner.status === "committed" || winner.status === "observed-present") {
          return reuseDurableIntent(context, commitContract, commitInput, winner);
        }
        throw new Error(
          `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} lost the race to intent `
          + `${winner.writeIntentId} (${winner.status}); `
          + "the staged page was discarded and nothing was clicked",
          { cause: error },
        );
      }
      throw error;
    }
  }

  // Preview runs the same initial probe and refusals as real execution, without storing settlement or advancing the run.
  async function executeDryRun(context: WriteSequencerContext): Promise<TransactionDryRunPreview> {
    const node = context.node;
    const commitContract = node.commit.uses;
    const prepareContract = node.prepare.uses;
    const envelope = context.run.envelope;
    if (!context.dryRun || !envelope.dryRun) {
      throw new TaskError(commitContract.id, "capability-unavailable", "Preview requires an accepted dry-run envelope.");
    }
    if (node.dryRun !== "stop-after-prepare") {
      throw new TaskError(commitContract.id, "capability-unavailable",
        `transaction node "${node.id}" declares dryRun:"${node.dryRun}"; there is no preview arm to run`);
    }
    const commitInput: unknown = commitContract.input.parse(context.previewBinding?.commit ?? node.commit.bind(context.scope));
    const samples = DryRunSampleSchema.array().parse(context.previewBinding?.samples ?? []);
    const usesSamples = samples.length > 0;
    const ancestors = new Set<string>();
    const includeAncestors = (ids: readonly string[]): void => {
      for (const id of ids) {
        if (ancestors.has(id)) continue;
        ancestors.add(id);
        const source = descriptorRuntimeNodes(context.descriptor).find(candidate => candidate.id === id);
        if (source === undefined) throw new Error("preview dependency is undeclared");
        includeAncestors(source.dependsOn);
      }
    };
    if (usesSamples) includeAncestors(node.dependsOn);
    if (samples.some(sample => !ancestors.has(sample.sourceNodeId)
      || !context.scope.dryRun?.transactions.some(step => step.nodeId === sample.sourceNodeId
        && step.preview.outcome.state === "would-prepare"))) {
      throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
    }
    if (!usesSamples && containsDryRunSample(commitInput)) throw new TaskError(commitContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
    const completion = commitContract.writeSafety.completion;
    const proofSchemaHash = deriveSchemaHash(completion.proofSchema, "output");
    const outputSchemaHash = deriveSchemaHash(commitContract.output, "output");
    const system = systemOf(commitContract.id);
    const keyRaw: unknown = Reflect.apply(commitContract.writeSafety.idempotency.key, undefined, [commitInput]);
    const key = IdempotencyKeySchema.parse(keyRaw);
    const keyDigest = deriveIdempotencyKeyDigest(system, key);
    refuseRetiredPermanentKeys(commitContract, commitInput, system, key, hasProtectedTransactionInput(context.run));
    const source = envelope.sourceBound;
    const repeatBindings = source?.protectedBindings ?? retainedRunProtectedBindings(context.run);
    const consent = source?.warnings.filter((warning) => warning.nodeId === node.id && warning.taskId === commitContract.id
      && warning.system === system && warning.businessKeyDigest === keyDigest);
    const siblings = deps.authority.authority.writeIntents.listByBusinessKey(system, keyDigest);
    if (siblings.some((intent) => intent.idempotencyKey !== key
      && intent.status !== "committed" && intent.status !== "observed-present")) {
      throw new Error("business key has an unresolved write occurrence");
    }
    if (source !== undefined && siblings.some((intent) => (intent.status === "committed" || intent.status === "observed-present")
      && (source.acknowledgment !== source.warningDigest || !consent?.some((warning) => warning.writeIntentId === intent.writeIntentId
        && warning.evidenceDigest === repeatEvidenceDigest(intent, repeatBindings))))) {
      throw new Error("confirmation-required: preview completion evidence changed");
    }


    /** The settlement the real path would reuse — DERIVED, never fabricated. */
    const presentFromProof = (proofRaw: unknown): Readonly<{ proof: JsonValue; output: JsonValue }> => {
      const proof = completion.proofSchema.parse(proofRaw);
      const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
      return Object.freeze({
        proof: JsonValueSchema.parse(proof),
        output: JsonValueSchema.parse(commitContract.output.parse(outputRaw)),
      });
    };

    /* beat ① — the durable permanent-key lookup, before any browser */
    const durable = deps.authority.authority.writeIntents.findByPermanentKey(system, key);
    if (durable !== undefined) {
      if (durable.status === "attempting") {
        throw new Error(
          `preview of "${node.id}" found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} mid-submit under run `
          + `${durable.runId} attempt `
          + `${String(durable.runAttempt)}; a preview may not run recovery, and reporting a settlement `
          + "it did not observe would fabricate a settlement",
        );
      }
      if (durable.status === "parked") {
        throw new Error(
          `preview of "${node.id}" found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} parked `
          + `(${durable.parkedCode}); stored detail is retained only in authority. `
          + "only the typed operator resolutions may release it, so there is nothing to rehearse",
        );
      }
      if (source === undefined && (durable.status === "committed" || durable.status === "observed-present")) {
        const stored = durable.status === "committed" ? durable.completionProof : durable.observedProof;
        if ((deps.authority.evidenceSchemaHash?.({ kind: "write-proof", id: durable.writeIntentId, generation: durable.generation }, durable, stored.schemaHash, proofSchemaHash) ?? stored.schemaHash) !== proofSchemaHash) {
          throw new Error(
            `preview of "${node.id}": write intent ${durable.writeIntentId} retains proof bound to schema `
            + `${stored.schemaHash.slice(0, 12)}…, and ${commitContract.id} currently requires `
            + `${proofSchemaHash.slice(0, 12)}…; refusing to rehearse a drifted proof`,
          );
        }
        const settled = presentFromProof(stored.value);
        if (requiresI9ReuseProof(commitContract.id)) await requireFreshI9ReuseProof(context, commitContract, commitInput, durable);
        await requireHistoricalContactPresent(context, commitContract, commitInput, durable);
        return TransactionDryRunPreviewSchema.parse({
          kind: "transaction-dry-run-preview",
          nodeId: String(node.id),
          probe: {
            state: "durable-intent",
            status: durable.status,
            proof: { schemaHash: proofSchemaHash, value: settled.proof },
            output: { schemaHash: outputSchemaHash, value: settled.output },
          },
          outcome: { state: "already-present", proofSource: "durable-intent" },
          observedAt: instant(),
        });
      }
      // retryable — the real path re-fences after a fresh probe, so the preview
      // goes on to that probe exactly as the real path does.
    }

    /* beat ① — the policy-controlled live probe, on its own read lease */
    const mustProbe = !usesSamples && (source !== undefined || node.probePolicy === "always"
      || durable !== undefined || envelope.attempt > 1);
    let probe: z.input<typeof DryRunProbeObservationSchema>;
    if (!mustProbe) {
      probe = { state: "not-required", reason: usesSamples ? "preview-only-sample" : "policy-retries-and-recovery-only" };
    } else {
      let verdict: RuntimeProbeVerdict;
      try {
        verdict = await runLiveProbe(context, commitContract, commitInput);
      } catch (error) {
        rethrowIfOwnerLost(error);
        throw new WriteSafetyAuthorityError(
          `preview probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} failed; `
            + "the preview refuses because the real run could not prove a safe target state",
          authorityReason(context.run, "preview-probe-exception", "exception", error),
          error,
        );
      }
      if (verdict.state === "ambiguous" || verdict.state === "unknown") {
        const detail = verdict.state === "ambiguous"
          ? `found ${String(verdict.matches)} matches`
          : "is indeterminate";
        throw new WriteSafetyAuthorityError(
          `preview probe for ${commitContract.id} ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} ${detail}; `
          + "the real run would refuse to "
          + "fence or click here, so the preview refuses too rather than staging a page it could not use",
          authorityReason(context.run,
            verdict.state === "ambiguous" ? "preview-probe-ambiguous" : "preview-probe-unknown",
            "probe",
            verdict,
          ),
        );
      }
      if (verdict.state === "present" && source !== undefined) {
        const raw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
        const settled = presentFromProof(raw);
        const proof = { schemaHash: proofSchemaHash, value: settled.proof };
        if (source.acknowledgment !== source.warningDigest
          || !consent?.some((warning) => warning.evidenceDigest === repeatProofDigest(proof, repeatBindings))) {
          throw new Error("confirmation-required: preview found unacknowledged completion evidence");
        }
        probe = { state: "present", proof, output: { schemaHash: outputSchemaHash, value: settled.output } };
      } else if (verdict.state === "present") {
        if (durable !== undefined) {
          throw new Error(
            `preview probe found ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} present, but its permanent intent `
            + `${durable.writeIntentId} is `
            + `${durable.status}; a settled-absent key that now reads present needs the operator, not a guess`,
          );
        }
        const settled = presentFromProof(verdict.proof);
        return TransactionDryRunPreviewSchema.parse({
          kind: "transaction-dry-run-preview",
          nodeId: String(node.id),
          probe: {
            state: "present",
            proof: { schemaHash: proofSchemaHash, value: settled.proof },
            output: { schemaHash: outputSchemaHash, value: settled.output },
          },
          outcome: { state: "already-present", proofSource: "live-probe" },
          observedAt: instant(),
        });
      }
      if (verdict.state === "absent" && verdict.evidence.idempotencyKeyDigest !== keyDigest) {
        throw new WriteSafetyAuthorityError(
          `preview probe absent evidence does not match ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))}; `
          + "refusing to treat foreign evidence as absence",
          authorityReason(context.run, "preview-probe-foreign-absence", "probe", verdict),
        );
      }
      if (verdict.state === "absent") probe = { state: "absent", evidence: verdict.evidence };
    }

    /* the staged rehearsal — reached only when the real run would fence */
    const prepareTask = requireTask(prepareContract.id, "prepare");
    const commitTask = requireTask(commitContract.id, "commit");
    const need = commitTask.impl.sessions[0];
    if (need === undefined) throw new Error(`${commitContract.id} declares no transaction session need`);
    const instance = resolvedInstanceFor(context, need.system);
    return deps.sessions.withDriver(need, instance, context.signal, async (driver, captureScreenshot) => {
      const prepareInput: unknown = prepareContract.input.parse(context.previewBinding?.prepare ?? node.prepare.bind(context.scope));
      if (!usesSamples && containsDryRunSample(prepareInput)) throw new TaskError(prepareContract.id, "DRY_RUN_SAMPLE_UNDECLARED", "Dry-run sample values require declared preview provenance.");
      const prepareStep = bufferTaskStep(context, "prepare");
      let prepareOutput: unknown;
      try {
        const { raw } = await invokeBoundedTask(
          deps,
          prepareContract.id,
          context.signal,
          (innerSignal, recordData) => {
            const runImpl = RunnableTaskSchema.parse(prepareTask.impl.run);
            return runImpl({
              input: prepareInput,
              ctx: { ...taskCtx(prepareContract.id, innerSignal, recordData, prepareStep.log), driver,
                captureScreenshot: () => captureScreenshot() },
            });
          },
          batch => prepareStep.observe(prepareContract.id, batch),
        );
        prepareOutput = prepareContract.output.parse(raw);
      } catch (error) {
        throw preserveTaskFailure(context, "prepare", error, prepareStep.finish);
      }
      prepareStep.finish("done");
      const stagedPageState = stagedPageStateOf(prepareOutput, prepareContract);
      const observedAt = instant();
      const subjectSpec = commitContract.subject;
      type PreviewOutcome = z.input<typeof TransactionDryRunPreviewSchema>["outcome"];
      let subject: Extract<PreviewOutcome, { state: "would-prepare" }>["subject"];
      if (subjectSpec.kind === "none") {
        subject = { state: "unscoped", reviewedReasonId: subjectSpec.reviewedReasonId ?? "unscoped" };
      } else {
        try {
          const proof = await buildBindingProof({
            driver,
            subject: subjectSpec,
            commitContract,
            commitInput,
            context,
            leaseId: deps.ids.uuid(),
            stagedPageState,
            afterPrepareSpanPath: `${TraceIdSchema.parse(context.run.envelope.traceId)}/${String(node.id)}/prepare`,
          });
          if (proof.kind !== "subject-match") throw new Error("person subject produced a non-subject proof");
          subject = { state: "match", evidence: proof.expected };
        } catch (error) {
          rethrowIfOwnerLost(error);
          throw new Error(
            `dry-run subject observation for "${node.id}" did not match; the real write would refuse to fence: `
            + `${error instanceof Error ? error.message : "non-Error"}`,
            { cause: error },
          );
        }
      }
      await captureScreenshot();
      return TransactionDryRunPreviewSchema.parse({
        kind: "transaction-dry-run-preview",
        nodeId: String(node.id),
        probe,
        outcome: {
          state: "would-prepare",
          prepare: {
            schemaHash: deriveSchemaHash(prepareContract.output, "output"),
            value: JsonValueSchema.parse(prepareOutput),
          },
          subject,
        },
        observedAt,
      });
    }, { taskId: prepareContract.id, nodeId: String(node.id), attempt: envelope.attempt, log: context.captureLog ?? deps.log,
      ...(samples.length === 0 ? {} : { sampleLabels: samples.map(sample => `${sample.label}: ${sample.field} = ${JSON.stringify(sample.value)}`) }),
    });
  }

  return Object.freeze({ executeTransaction, executeDryRun });
}
