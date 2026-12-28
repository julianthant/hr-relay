import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { rethrowIfOwnerLost } from "../../runs/lifecycle/run-record-service.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";
import { completeProtectedWrite } from "./mandatory-saved-verification.js";
import type { AnyTask } from "../../../workflow-kit/task.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { FingerprintSchema, TraceIdSchema, type TraceId } from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { assertMintedMutationCapability, mintMutationCapability } from "../../../workflow-kit/mutation-capability.js";
import { deriveWriteBindingProofDigest, type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { ExecutorSpanEvent } from "../../logs/span-emitter.js";
import { WriteParkedError } from "../execution/run-execution-write.js";
import type { WriteSequencer, WriteSequencerContext } from "../execution/run-execution-write.js";
import { beginBoundedTask, RunnableTaskSchema, taskCtx } from "./bounded-task.js";
import type { TransactionDriverOperation, WriteSequencerDependencies } from "./write-sequencer/write-sequencer-ports.js";
import { observeStagedSubject, stageWritePage } from "./write-sequencer/write-staging.js";
import { abortedWithoutControl, FenceLostRaceError, fenceWrite, prepareWriteFence, refuseRequestedCancellation, saveNotStarted } from "./write-sequencer/write-fence.js";
import { verifySavedEffect } from "./write-sequencer/saved-effect-verification.js";
import { admitTransaction, validateReviewWrite } from "./write-sequencer/transaction-admission.js";
import { executeTransactionPreview } from "./write-sequencer/transaction-preview.js";
import { aggregateSecondaryFailure, authorityReason, PostFenceWriteFailure, requireSuccessfulCommit, unprovedTransactionLease } from "./write-sequencer/write-failure.js";
import type { TransactionDryRunPreview } from "../../../rules/write-safety/write-safety-primitives.js";
import { cancelledProofServices, createSequencerRuntime, systemOf } from "./write-runtime.js";
import type { SequencerRuntime } from "./write-runtime.js";

export { assertMintedMutationCapability as assertSequencerMintedMutationCapability };

export { WriteParkedError };
export { refuseOpenSubjectWrite } from "./write-sequencer/open-subject-write.js";
export const cancelledSaveProof = cancelledProofServices();

export class StagedPageDiscardedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StagedPageDiscardedError";
  }
}

export type {
  TransactionSessionHost,
  WriteSequencerAuthority,
  WriteSequencerHooks,
  WriteSequencerRepositories,
} from "./write-sequencer/write-sequencer-ports.js";

export interface ProductionWriteSequencer extends WriteSequencer {
  executeDryRun(context: WriteSequencerContext): Promise<TransactionDryRunPreview>;
}

export type { TransactionDryRunPreview };

type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;

type StagingAdmission = Extract<Awaited<ReturnType<typeof admitTransaction>>, { state: "staging" }>;
type CommitPlan = Readonly<{
  admission: StagingAdmission;
  commitTask: AnyTask;
  prepareTask: AnyTask;
  trace: TraceId;
  afterPrepareSpanPath: string;
  assertProbeFresh: () => void;
  deliverCommitEnd: () => void;
}>;
type CommitCustody = { retainedIntent: AttemptingIntent | undefined; commitEnd: ExecutorSpanEvent | undefined };

export function validateReviewCheckpoint(
  authority: Pick<WriteSequencerDependencies["authority"], "authority" | "runLifecycle">,
  context: WriteSequencerContext, stored: RunCheckpointRecord,
): void {
  validateReviewWrite(authority, systemOf, context, stored);
}

export function createWriteSequencer(deps: WriteSequencerDependencies): ProductionWriteSequencer {
  const runtime = createSequencerRuntime(deps, (...args) => deps.sessions.withDriver(...args));
  return Object.freeze({
    executeTransaction: (context: WriteSequencerContext) => executeTransaction(runtime, context),
    executeDryRun: (context: WriteSequencerContext) => executeTransactionPreview(deps, runtime.previewPorts, context),
  });
}

type DriverLease = Parameters<TransactionDriverOperation<unknown>>;
interface CommitExecution {
  runtime: SequencerRuntime;
  plan: CommitPlan;
  custody: CommitCustody;
  lease: DriverLease;
}

function runCommitInLease(runtime: SequencerRuntime, plan: CommitPlan, custody: CommitCustody, lease: DriverLease): Promise<unknown> {
  const { settlement, steps: { reportDiagnosticFailure } } = runtime;
  const { admission: { input: { context } }, deliverCommitEnd } = plan;
  return completeProtectedWrite({
    performCommitAndVerify: () => performCommitAndVerify({ runtime, plan, custody, lease }),
    settleVerified: async proof => {
      const settled = await settlement.settleVerified({ ...proof, context, proofSource: "normal-output", deliverCommitEnd });

      custody.retainedIntent = undefined;
      return settled;
    },
    onSettled: (settled, proof) => context.onDurableCommit?.({
      writeIntentId: proof.intent.writeIntentId,
      confirmedAt: settled.confirmedAt,
      proofDigest: sha256Hex(canonicalJsonStringify(settled.proof.value)),
    }),
    reportDeliveryFailure: () => reportDiagnosticFailure(context),
    projectSettled: settled => ({
      disposition: "committed" as const, proofSource: "normal-output" as const,
      output: settled.output.value, proof: settled.proof.value
    }),
  });
}

async function performCommitAndVerify(execution: CommitExecution) {
  const { runtime: { deps, steps }, plan, lease: [driver, ownership, captureScreenshot] } = execution;
  const { admission, prepareTask, trace, afterPrepareSpanPath, assertProbeFresh } = plan;
  const { input, identity, ready } = admission;
  const { context, commitContract, prepareContract, envelope, commitInput, prepareInput } = input;
  const { system, key, keyDigest, occurrence } = identity;
  const { durable, generation, expectedVersion: refenceExpectedVersion } = ready;
  const leaseId = deps.ids.uuid();

  const { stagedPageState } = await stageWritePage(deps, steps, {
    context, driver, signal: ownership.signal, prepareTask, prepareInput, prepareContract,
    captureInTask: () => captureScreenshot("step"),
    capturePrepared: () => captureScreenshot("step"),
  });

  const bindingProof = await observeStagedSubject(deps, {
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

  assertProbeFresh();

  const fence = prepareWriteFence(deps, {
    context, envelope, trace, leaseId, bindingProof, bindingProofDigest,
    system, key, keyDigest, occurrence, generation, refenceExpectedVersion, durable,
  }, steps.transactionTaskSpanPath);
  return invokeFencedCommit(execution, fence);
}

type PreparedFence = ReturnType<typeof prepareWriteFence>;
type Finish = ReturnType<SequencerRuntime["steps"]["startTaskStep"]>;

async function invokeFencedCommit(execution: CommitExecution, fence: PreparedFence) {
  const { runtime: { deps, steps }, plan, lease: [, ownership] } = execution;
  const { preserveTaskFailure, reportDiagnosticFailure, startTaskStep } = steps;
  const { admission, assertProbeFresh } = plan;
  const { input: { context, commitContract, commitInput }, identity: { system, key, keyDigest }, ready: { expectedVersion: refenceExpectedVersion, absence } } = admission;
  const { intentRecord, attemptRecord } = fence;
  const recordCommitFinish = startTaskStep(context, "commit");
  let fencedRecord: WriteIntentRecord;
  try {
    if (deps.flushDiagnostics !== undefined) await deps.flushDiagnostics();
    if (ownership.signal.aborted) {
      throw ownership.signal.reason instanceof Error
        ? ownership.signal.reason
        : new Error(`${commitContract.id} was cancelled before its write fence`);
    }
    fencedRecord = fenceWrite(deps, {
      context, intentRecord, attemptRecord, refenceExpectedVersion, keyDigest, absence, assertProbeFresh,
      subjectWrite: { commitContract, commitInput, system, key },
    });
  } catch (error) {
    rethrowIfOwnerLost(error);
    throw preserveTaskFailure(context, "commit", error, outcome => {
      const end = recordCommitFinish(absence !== undefined && abortedWithoutControl(deps, context) ? "failed" : outcome);
      try { deps.emitter.emit(end); } catch { reportDiagnosticFailure(context); }
    });
  }
  const fenced = retainFence(execution, fencedRecord, recordCommitFinish);
  return commitAndVerify(execution, fenced, recordCommitFinish, fence.deferredFenceEvent);
}

function retainFence({ custody, plan }: CommitExecution, fencedRecord: WriteIntentRecord, recordCommitFinish: Finish) {
  const { input: { context }, identity: { keyDigest } } = plan.admission;
  if (fencedRecord.status !== "attempting") {
    custody.commitEnd = recordCommitFinish("failed");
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
  custody.retainedIntent = fenced;

  return fenced;
}

function invokeCommit(execution: CommitExecution, fenced: AttemptingIntent, recordCommitFinish: Finish,
  commitDiagnostics: ReturnType<SequencerRuntime["steps"]["bufferCommitDiagnostics"]>) {
  const { runtime: { deps }, plan, custody, lease: [driver, ownership] } = execution;
  const { commitTask, assertProbeFresh, admission: { input: { commitContract, commitInput }, probeDeadline } } = plan;
  try {
    ownership.retainAfterFence();
    const capability = mintMutationCapability(fenced.generation, fenced.bindingProofDigest, () => probeDeadline - deps.clock.monotonicMs());
    return beginBoundedTask(
      deps,
      commitContract.id,
      ownership.signal,
      { run: (innerSignal, recordData) => {
        const runImpl = RunnableTaskSchema.parse(commitTask.impl.run);
        assertProbeFresh();
        return runImpl({
          input: commitInput,
          ctx: { ...taskCtx(commitContract.id, innerSignal, recordData, commitDiagnostics.log), driver, mutation: capability },
        });
      },
      onRecord: commitDiagnostics.observe },
    );
  } catch (error) {
    custody.commitEnd = recordCommitFinish("failed");
    throw error;
  }
}

async function commitAndVerify(execution: CommitExecution, fenced: AttemptingIntent, recordCommitFinish: Finish,
  deferredFenceEvent: PreparedFence["deferredFenceEvent"]) {
  const { runtime: { deps, steps, requireTask }, custody, plan, lease: [driver, ownership, captureScreenshot] } = execution;
  const { context, commitContract, commitInput, envelope } = plan.admission.input;
  const { bufferCommitDiagnostics } = steps;
  const commitDiagnostics = bufferCommitDiagnostics(context, commitContract.id);
  let commitSettlement:
    | Readonly<{ state: "done"; raw: unknown }>
    | Readonly<{ state: "failed"; error: unknown }>;
  const commitInvocation = invokeCommit(execution, fenced, recordCommitFinish, commitDiagnostics);
  try {
    const { raw } = await commitInvocation.bounded;
    commitSettlement = { state: "done", raw };
  } catch (boundedFailure) {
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

  custody.commitEnd = recordCommitFinish(commitSettlement.state);
  const { captureFailure, emissionFailure } = await commitDiagnostics.captureAndDeliver(
    () => captureScreenshot("after-submit"), deferredFenceEvent,
  );
  const rawCommitOutput = requireSuccessfulCommit({ run: context.run, intent: fenced }, commitContract.id, commitSettlement, emissionFailure);
  const captured = await verifySavedEffect(deps, { steps, requireTask }, {
    context, signal: ownership.signal, commitContract, commitInput, driver,
    rawCommitOutput, captureScreenshot: () => captureScreenshot("step"), intent: fenced, envelope,
    ...(emissionFailure === undefined ? {} : { diagnosticFailure: emissionFailure }),
    ...(captureFailure === undefined ? {} : { captureFailure }),
  });
  return { state: "new" as const, proof: { intent: fenced, ...captured } };
}

async function executeTransaction(runtime: SequencerRuntime, context: WriteSequencerContext): Promise<unknown> {
  const { deps, steps, admissionPorts, requireTask, resolvedInstanceFor } = runtime;
  refuseRequestedCancellation(deps, context);
  const admission = await admitTransaction(deps, admissionPorts, context);
  if (admission.state === "completed") return admission.outcome;
  const { input, probeDeadline } = admission;
  const { node, commitContract, envelope } = input;
  const assertProbeFresh = () => requireFreshProbe(deps, node, probeDeadline);
  const { commitTask, prepareTask, need } = transactionTasks(requireTask, input);
  const instance = resolvedInstanceFor(context, need.system);
  const trace = TraceIdSchema.parse(envelope.traceId);
  const afterPrepareSpanPath = `${trace}/${String(node.id)}/prepare`;
  const custody: CommitCustody = { retainedIntent: undefined, commitEnd: undefined };
  const deliverCommitEnd = () => {
    if (custody.commitEnd === undefined) return;
    try { deps.emitter.emit(custody.commitEnd); }
    catch { steps.reportDiagnosticFailure(context); }
  };
  const plan = { admission, commitTask, prepareTask, trace, afterPrepareSpanPath, assertProbeFresh, deliverCommitEnd };
  const commitInLease: TransactionDriverOperation<unknown> = (...lease) => runCommitInLease(runtime, plan, custody, lease);
  try {
    return await deps.sessions.withTransactionDriver(need, instance, context.signal, { operation: commitInLease,
      screenshotOwner: {
        taskId: commitContract.id, nodeId: String(node.id), attempt: envelope.attempt,
        log: {
          warn(message, fields) {
            (context.captureLog ?? deps.log).warn(message, {
              ...fields,
              ...(custody.retainedIntent === undefined ? {} : {
                writeIntentId: custody.retainedIntent.writeIntentId,
                writeAttemptId: custody.retainedIntent.currentAttemptId, generation: custody.retainedIntent.generation
              }),
            });
          }
        },
      } },
    );
  } catch (error) {
    return handleLeaseFailure(runtime, plan, custody, error);
  }
}

function requireFreshProbe(deps: WriteSequencerDependencies, node: StagingAdmission["input"]["node"], probeDeadline: number) {
  if (deps.clock.monotonicMs() >= probeDeadline) {
    throw new StagedPageDiscardedError(
      `transaction "${node.id}" exceeded its ${String(node.probeToFenceMaxMs)}ms probe-to-fence budget; `
      + "the staged page is discarded and nothing was clicked",
    );
  }
}

function handleLeaseFailure(runtime: SequencerRuntime, plan: CommitPlan, custody: CommitCustody, error: unknown) {
  const { settlement, settledWriteReuse } = runtime;
  const { deliverCommitEnd, admission: { input: { context, commitContract, commitInput }, identity: { keyDigest }, ready } } = plan;
  const { retainedIntent, commitEnd } = custody;

  if (retainedIntent === undefined) rethrowIfOwnerLost(error);
  if (error instanceof PostFenceWriteFailure) {
    return settlement.parkAfterFence({ context, failure: error, cause: error, deliverCommitEnd });
  }
  if (error instanceof AggregateError && error.cause instanceof PostFenceWriteFailure
    && error.cause.authorityReason.evidence.kind === "settlement") {
    return settlement.parkAfterFence({ context, failure: error.cause, cause: error, deliverCommitEnd });
  }
  if (retainedIntent !== undefined) {
    const failure = unprovedTransactionLease(context.run, retainedIntent, commitContract.id, error);
    return settlement.parkAfterFence({ context, failure, cause: failure, deliverCommitEnd });
  }
  if (error instanceof FenceLostRaceError) {
    const winner = error.existing;
    if (winner.status === "committed" || winner.status === "observed-present") {
      return settledWriteReuse.reuseDurableIntent({ context, commitContract, commitInput, durable: winner });
    }
    throw new Error(
      `write fence for ${idempotencyKeyDigestReference(keyDigest, hasProtectedTransactionInput(context.run))} lost the race to intent `
      + `${winner.writeIntentId} (${winner.status}); `
      + "the staged page was discarded and nothing was clicked",
      { cause: error },
    );
  }
  throw ready.absence === undefined || commitEnd !== undefined ? error : saveNotStarted(commitContract.id, error);
}

function transactionTasks(requireTask: SequencerRuntime["requireTask"], { node, commitContract, prepareContract }: StagingAdmission["input"]) {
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
  return { commitTask, prepareTask, need };
}
