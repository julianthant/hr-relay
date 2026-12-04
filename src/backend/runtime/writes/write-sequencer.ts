import { rethrowIfOwnerLost, RunLifecycleRefusedError } from "../../runs/lifecycle/run-record-service.js";
import { hasProtectedTransactionInput } from "../../../models/write-safety/protected-input.js";
import { isFreshOccurrenceProof } from "../gates/repeat-proof.js";
import { runMandatorySavedVerification, completeProtectedWrite } from "./mandatory-saved-verification.js";

import { z } from "zod";
import type { AnyTask, BrowserDriver } from "../../../workflow-kit/task.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type {
  AnyCommitTaskContract,
} from "../../../models/task/task-contract.js";
import {
  ActorIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  LeaseIdSchema,
  TraceIdSchema,
  WriteAttemptIdSchema,
  WriteIntentIdSchema,
} from "../../../rules/identity/ids.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { idempotencyKeyDigestReference } from "../../../rules/redaction/redaction.js";
import { assertMintedMutationCapability, mintMutationCapability } from "../../../workflow-kit/mutation-capability.js";
import {
  deriveWriteBindingProofDigest,
  probeVerdictSchema,
  WriteAttemptRecordSchema,
  WriteIntentRecordSchema,
  type WriteAuthorityReason,
  type WriteAuthorityReasonCode,
  type WriteIntentRecord,
} from "../../../rules/write-safety/write-safety.js";
import type { WriteIntentParkCode } from "../../storage/sqlite/write-commit-contracts.js";
import type { ExecutorSpanEvent } from "../../logs/span-emitter.js";
import { ExecutorSpanEventSchema } from "../../logs/span-emitter.js";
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
import { admitTransaction, requireCurrentPermanentKey } from "./write-sequencer/transaction-admission.js";
import { executeTransactionPreview } from "./write-sequencer/transaction-preview.js";
import { recoverOwnIntent } from "./write-sequencer/inline-write-recovery.js";
import { createSettledWriteReuse } from "./write-sequencer/settled-write-reuse.js";
import { createWriteSettlement } from "./write-sequencer/write-settlement.js";
import { createTransactionProbe } from "./write-sequencer/transaction-probe.js";
import { createTransactionTaskSteps } from "./write-sequencer/transaction-task-steps.js";
import {
  aggregateSecondaryFailure,
  authorityExceptionDetail,
  authorityReason,
  containsSchemaFailure,
  failureMessage,
  PostFenceWriteFailure,
} from "./write-sequencer/write-failure.js";

/* ── the mutation capability — this module is the SOLE minting point ──────── */


export { assertMintedMutationCapability as assertSequencerMintedMutationCapability };

/* ── typed failure surfaces ──────────────────────────────────────────────── */


export { WriteParkedError };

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

export type {
  TransactionSessionHost,
  WriteSequencerAuthority,
  WriteSequencerHooks,
  WriteSequencerRepositories,
} from "./write-sequencer/write-sequencer-ports.js";

export interface ProductionWriteSequencer extends WriteSequencer {
  executeDryRun(context: WriteSequencerContext): Promise<TransactionDryRunPreview>;
}

/* ── dry-run preview (ref workflow-model: prepare + observe, zero intent/fence) ─── */


import {
  TransactionDryRunPreviewSchema,
  type TransactionDryRunPreview,
} from "../../../rules/write-safety/write-safety-primitives.js";
export { TransactionDryRunPreviewSchema };
export type { TransactionDryRunPreview };

/* ── small helpers ───────────────────────────────────────────────────────── */

type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;

function systemOf(taskId: string) {
  return BrowserSystemIdSchema.parse(taskId.slice(0, taskId.lastIndexOf("/")));
}

/* ── the sequencer ───────────────────────────────────────────────────────── */

export function createWriteSequencer(deps: WriteSequencerDependencies): ProductionWriteSequencer {
  const operator = ActorIdSchema.parse(deps.operator);
  z.number().int().positive().parse(deps.taskDeadlineMs);
  const taskIndex = taskIndexOf(deps.stores);
  const instant = () => IsoInstantSchema.parse(deps.clock.now().toISOString());
  const steps = createTransactionTaskSteps(deps);
  const {
    bufferCommitDiagnostics,
    bufferTaskStep,
    preserveTaskFailure,
    reportDiagnosticFailure,
    startTaskStep,
    transactionTaskSpanPath,
  } = steps;

  const probe = createTransactionProbe(deps, {
    steps, resolveInstance: (context, taskId) => resolvedInstanceFor(context, systemOf(taskId)),
  });
  const settlement = createWriteSettlement(deps, operator, reportDiagnosticFailure);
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
      const invocation = beginBoundedTask(
        deps, completion.verify.taskId, input.signal,
        (innerSignal, recordData) => {
          const run = RunnableTaskSchema.parse(verifyTask.impl.run);
          return run({
            input: verifyInput,
            ctx: { ...taskCtx(completion.verify.taskId, innerSignal, recordData, step.log), driver: input.driver },
          });
        },
        batch => step.observe(completion.verify.taskId, batch),
      );
      // The verifier can keep using the driver after its deadline fires.
      const { raw } = await invocation.bounded.finally(() => invocation.settlement);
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


  function refuseRequestedCancellation(context: WriteSequencerContext): void {
    const current = deps.authority.authority.runs.get(context.run.envelope.runId);
    if (current === undefined) throw new Error("run disappeared before write fence");
    if (current.cancelRequested === true) throw new Error("run cancellation requested before write fence");
  }

  async function executeTransaction(context: WriteSequencerContext): Promise<unknown> {
    refuseRequestedCancellation(context);
    const admission = await admitTransaction(deps, admissionPorts, context);
    if (admission.state === "completed") return admission.outcome;
    const { input, identity, ready, probeDeadline } = admission;
    const { node, commitContract, prepareContract, envelope, commitInput, prepareInput } = input;
    const { system, key, keyDigest, occurrence } = identity;
    const { durable, generation, expectedVersion: refenceExpectedVersion } = ready;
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
        const { stagedPageState } = await stageWritePage(deps, steps, {
          context, driver, signal: ownership.signal, prepareTask, prepareInput, prepareContract,
          captureInTask: () => captureScreenshot("step"),
          capturePrepared: () => captureScreenshot("step"),
        });

        /* beat ③ — kernel-owned fresh binding proof on this exact page */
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
              throw new RunLifecycleRefusedError(result, { cause: new WorkerControlRefusal("worker-execution-lost") });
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
          rethrowIfOwnerLost(error);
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
          commitDiagnostics.deliver(deferredFenceEvent);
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
          const settled = await settlement.settleVerified({ ...proof, context, proofSource: "normal-output", deliverCommitEnd });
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
        return settlement.parkAfterFence({ context, failure: error, cause: error, deliverCommitEnd });
      }
      if (error instanceof AggregateError && error.cause instanceof PostFenceWriteFailure
        && error.cause.authorityReason.evidence.kind === "settlement") {
        return settlement.parkAfterFence({ context, failure: error.cause, cause: error, deliverCommitEnd });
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

  const executeDryRun = (context: WriteSequencerContext): Promise<TransactionDryRunPreview> =>
    executeTransactionPreview(deps, previewPorts, context);

  return Object.freeze({ executeTransaction, executeDryRun });
}
