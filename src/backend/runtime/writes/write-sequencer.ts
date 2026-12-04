import { rethrowIfOwnerLost } from "../../runs/lifecycle/run-record-service.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";
import { completeProtectedWrite } from "./mandatory-saved-verification.js";

import { z } from "zod";
import type { AnyTask } from "../../../workflow-kit/task.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import {
  ActorIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  TraceIdSchema,
  type TraceId,
} from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { assertMintedMutationCapability, mintMutationCapability } from "../../../workflow-kit/mutation-capability.js";
import {
  deriveWriteBindingProofDigest,
  type WriteIntentRecord,
} from "../../../rules/write-safety/write-safety.js";
import type { ExecutorSpanEvent } from "../../logs/span-emitter.js";
import { WriteParkedError } from "../execution/run-execution-write.js";
import type { WriteSequencer, WriteSequencerContext } from "../execution/run-execution-write.js";
import {
  beginBoundedTask,
  RunnableTaskSchema,
  taskCtx,
  taskIndexOf,
  type BoundedTaskInvocation,
} from "./bounded-task.js";
import type { TransactionDriverOperation, TransactionSessionHost, WriteSequencerDependencies } from "./write-sequencer/write-sequencer-ports.js";
import { observeStagedSubject, stageWritePage } from "./write-sequencer/write-staging.js";
import { FenceLostRaceError, fenceWrite, prepareWriteFence, refuseRequestedCancellation } from "./write-sequencer/write-fence.js";
import { verifySavedEffect } from "./write-sequencer/saved-effect-verification.js";
import { admitTransaction, requireCurrentPermanentKey } from "./write-sequencer/transaction-admission.js";
import { executeTransactionPreview } from "./write-sequencer/transaction-preview.js";
import { recoverOwnIntent } from "./write-sequencer/inline-write-recovery.js";
import { createSettledWriteReuse } from "./write-sequencer/settled-write-reuse.js";
import { createWriteSettlement } from "./write-sequencer/write-settlement.js";
import { createTransactionProbe } from "./write-sequencer/transaction-probe.js";
import { createTransactionTaskSteps } from "./write-sequencer/transaction-task-steps.js";
import {
  aggregateSecondaryFailure,
  authorityReason,
  PostFenceWriteFailure,
  requireSuccessfulCommit,
  unprovedTransactionLease,
} from "./write-sequencer/write-failure.js";

export { assertMintedMutationCapability as assertSequencerMintedMutationCapability };

export { WriteParkedError };

/** The probe→fence budget elapsed: the staged page is discarded, nothing clicked. */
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

import type { TransactionDryRunPreview } from "../../../rules/write-safety/write-safety-primitives.js";
export type { TransactionDryRunPreview };

type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;

function systemOf(taskId: string) {
  return BrowserSystemIdSchema.parse(taskId.slice(0, taskId.lastIndexOf("/")));
}

function createSequencerRuntime(deps: WriteSequencerDependencies) {
  const operator = ActorIdSchema.parse(deps.operator);
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const taskIndex = taskIndexOf(deps.stores);
  const steps = createTransactionTaskSteps(deps);
  const probe = createTransactionProbe(deps, {
    steps, resolveInstance: (context, taskId) => resolvedInstanceFor(context, systemOf(taskId)),
  });
  const settlement = createWriteSettlement(deps, operator, steps.reportDiagnosticFailure);
  const settledWriteReuse = createSettledWriteReuse(deps, { probe, settlement });
  const admissionPorts = {
    systemOf, probe, settlement, settledWriteReuse,
    recoverOwnIntent: (input: Parameters<typeof recoverOwnIntent>[2]) => recoverOwnIntent(deps, { probe, settlement }, input),
  };
  const withPreviewDriver: TransactionSessionHost["withDriver"] = (...args) => deps.sessions.withDriver(...args);
  const previewPorts = {
    probe, steps, systemOf, requireTask, resolveInstance: resolvedInstanceFor, withPreviewDriver,
    requireCurrentPermanentKey: (input: Parameters<typeof requireCurrentPermanentKey>[1]) => requireCurrentPermanentKey(deps, input),
  };

  function requireTask(taskId: string, role: string): AnyTask {
    const task = taskIndex.get(taskId);
    if (task === undefined) throw new Error(`no store implements ${role} task ${taskId}`);
    return task;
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
  return { deps, steps, settlement, settledWriteReuse, admissionPorts, previewPorts, requireTask, resolvedInstanceFor };
}

type SequencerRuntime = ReturnType<typeof createSequencerRuntime>;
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

export function createWriteSequencer(deps: WriteSequencerDependencies): ProductionWriteSequencer {
  const runtime = createSequencerRuntime(deps);
  return Object.freeze({
    executeTransaction: (context: WriteSequencerContext) => executeTransaction(runtime, context),
    executeDryRun: (context: WriteSequencerContext) => executeTransactionPreview(deps, runtime.previewPorts, context),
  });
}

function runCommitInLease(
  runtime: SequencerRuntime, plan: CommitPlan, custody: CommitCustody,
  [driver, ownership, captureScreenshot]: Parameters<TransactionDriverOperation<unknown>>,
): Promise<unknown> {
  const { deps, steps, settlement, requireTask } = runtime;
  const { bufferCommitDiagnostics, preserveTaskFailure, reportDiagnosticFailure, startTaskStep, transactionTaskSpanPath } = steps;
  const { admission, commitTask, prepareTask, trace, afterPrepareSpanPath, assertProbeFresh, deliverCommitEnd } = plan;
  const { input, identity, ready, probeDeadline } = admission;
  const { context, commitContract, prepareContract, envelope, commitInput, prepareInput } = input;
  const { system, key, keyDigest, occurrence } = identity;
  const { durable, generation, expectedVersion: refenceExpectedVersion } = ready;
  const performCommitAndVerify = async () => {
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
    // Buffer fallible span and data sinks until the commit callback settles; none may interrupt fence-to-click.
    const { deferredFenceEvent, intentRecord, attemptRecord } = prepareWriteFence(deps, {
      context, envelope, trace, leaseId, bindingProof, bindingProofDigest,
      system, key, keyDigest, occurrence, generation, refenceExpectedVersion, durable,
    }, transactionTaskSpanPath);
    const recordCommitFinish = startTaskStep(context, "commit");
    let fencedRecord: WriteIntentRecord;
    try {
      // A failed log channel may still settle authority, but cannot admit a new external click.
      if (deps.flushDiagnostics !== undefined) await deps.flushDiagnostics();
      if (ownership.signal.aborted) {
        throw ownership.signal.reason instanceof Error
          ? ownership.signal.reason
          : new Error(`${commitContract.id} was cancelled before its write fence`);
      }
      refuseRequestedCancellation(deps, context);
      fencedRecord = fenceWrite(deps, {
        context, intentRecord, attemptRecord, refenceExpectedVersion, keyDigest, assertProbeFresh,
      });
    } catch (error) {
      rethrowIfOwnerLost(error);
      throw preserveTaskFailure(context, "commit", error, outcome => {
        const end = recordCommitFinish(outcome);
        try { deps.emitter.emit(end); } catch { reportDiagnosticFailure(context); }
      });
    }
    if (fencedRecord.status !== "attempting") {
      // Keep corrupt fence-result checks outside the pre-fence catch; no emitter may run after a claimed fence.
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

    const commitDiagnostics = bufferCommitDiagnostics(context, commitContract.id);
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
            ctx: { ...taskCtx(commitContract.id, innerSignal, recordData, commitDiagnostics.log), driver, mutation: capability },
          });
        },
        commitDiagnostics.observe,
      );
    } catch (error) {
      custody.commitEnd = recordCommitFinish("failed");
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
  };
  return completeProtectedWrite({
    performCommitAndVerify,
    settleVerified: async proof => {
      const settled = await settlement.settleVerified({ ...proof, context, proofSource: "normal-output", deliverCommitEnd });
      // A later lease cleanup failure cannot park a durably committed Save.
      custody.retainedIntent = undefined;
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
}

async function executeTransaction(runtime: SequencerRuntime, context: WriteSequencerContext): Promise<unknown> {
  const { deps, steps, admissionPorts, settlement, settledWriteReuse, requireTask, resolvedInstanceFor } = runtime;
  refuseRequestedCancellation(deps, context);
  const admission = await admitTransaction(deps, admissionPorts, context);
  if (admission.state === "completed") return admission.outcome;
  const { input, identity: { keyDigest }, probeDeadline } = admission;
  const { node, commitContract, prepareContract, envelope, commitInput } = input;
  const assertProbeFresh = (): void => {
    if (deps.clock.monotonicMs() >= probeDeadline) {
      throw new StagedPageDiscardedError(
        `transaction "${node.id}" exceeded its ${String(node.probeToFenceMaxMs)}ms probe-to-fence budget; `
        + "the staged page is discarded and nothing was clicked",
      );
    }
  };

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
  const custody: CommitCustody = { retainedIntent: undefined, commitEnd: undefined };
  const deliverCommitEnd = () => {
    if (custody.commitEnd === undefined) return;
    try { deps.emitter.emit(custody.commitEnd); }
    catch { steps.reportDiagnosticFailure(context); }
  };
  const plan = { admission, commitTask, prepareTask, trace, afterPrepareSpanPath, assertProbeFresh, deliverCommitEnd };
  const commitInLease: TransactionDriverOperation<unknown> = (...lease) => runCommitInLease(runtime, plan, custody, lease);
  try {
    return await deps.sessions.withTransactionDriver(need, instance, context.signal, commitInLease,
      { taskId: commitContract.id, nodeId: String(node.id), attempt: envelope.attempt,
        log: { warn(message, fields) { (context.captureLog ?? deps.log).warn(message, { ...fields,
          ...(custody.retainedIntent === undefined ? {} : { writeIntentId: custody.retainedIntent.writeIntentId,
            writeAttemptId: custody.retainedIntent.currentAttemptId, generation: custody.retainedIntent.generation }),
        }); } },
      },
    );
  } catch (error) {
    const { retainedIntent } = custody;
    // Before the fence nothing is retained, so a lost owner leaves; after it, recovery keeps its path.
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
      // The staged page is already poison-closed. Route the race winner:
      // committed / observed-present reuses its proof; anything else refuses.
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
    throw error;
  }
}
