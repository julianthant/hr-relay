import { z } from "zod";
import { runClaim } from "../../../../models/run/record.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import { IsoInstantSchema, type ActorId, type IsoInstant } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { isFreshParkedWriteAbsence, savedAnswerFenceRefusal } from "../../../../rules/write-safety/parked-resolution.js";
import { deriveWriteBindingProofDigest, type WriteAttemptRecord, type WriteAuthorityReason, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { notSavedHoldMessage } from "../../../runs/decisions/decision-catalog.js";
import { rethrowIfOwnerLost, RunLifecycleRefusedError } from "../../../runs/lifecycle/run-record-service.js";
import type { WriteIntentParkCode } from "../../../storage/sqlite/write-commit-contracts.js";
import { currentBuildId } from "../../build-id.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import { flushSettlementDiagnostics } from "../../execution/settlement-diagnostics.js";
import { isFreshOccurrenceProof } from "../../gates/repeat-proof.js";
import type { RuntimeProbeVerdict } from "../idempotency-probe.js";
import { rebuildCommitInput } from "../write-resolution-binding.js";
import { SavedAnswerRefusedError } from "./saved-answer-recovery.js";
import { proofFromPresentProbe, type createTransactionProbe } from "./transaction-probe.js";
import { authorityExceptionDetail, authorityReason, PostFenceWriteFailure } from "./write-failure.js";
import type { WriteSequencerDependencies } from "./write-sequencer-ports.js";
import type { createWriteSettlement } from "./write-settlement.js";

type RecoveryDeps = Pick<WriteSequencerDependencies, "authority" | "clock" | "flushDiagnostics" | "log">;
type Settlement = Pick<ReturnType<typeof createWriteSettlement>, "parkAfterFence" | "settleVerified">;
type RecoveryServices = Readonly<{
  probe: Pick<ReturnType<typeof createTransactionProbe>, "runLiveProbe">;
  settlement: Settlement;
}>;

type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
type OwnIntent = Extract<WriteIntentRecord, { status: "attempting" | "parked" }>;
type PresentVerdict = Extract<RuntimeProbeVerdict, { state: "present" }>;
type AbsentVerdict = Extract<RuntimeProbeVerdict, { state: "absent" }>;

type InlineRecoveryInput = Readonly<{
  context: WriteSequencerContext;
  commitContract: AnyCommitTaskContract;
  commitInput: unknown;
  intent: OwnIntent;
  recheckKeyDigest?: string;
  savedAnswer?: boolean;
  absenceOperator?: ActorId;
}>;

type ConfirmedAbsence = Readonly<{
  context: WriteSequencerContext;
  intent: ParkedIntent;
  absenceOperator: ActorId;
  recheck: NonNullable<ParkedIntent["recheck"]>;
  verdict: AbsentVerdict;
  resolvedAt: IsoInstant;
  probeCompletedAt: number;
  observedRunVersion: number;
}>;

class OriginalInputUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super("Relay could not confirm what the original attempt tried to write, so it did not check. The write stays parked.", { cause });
    this.name = "OriginalInputUnconfirmedError";
  }
}

function provesOriginalAttempt(input: InlineRecoveryInput, proof: unknown): boolean {
  const { commitContract, commitInput, intent } = input;
  const transactionId = intent.status === "parked" ? intent.recheck?.transactionId : undefined;
  if (transactionId !== undefined && !z.looseObject({ transactionId: z.literal(transactionId) }).safeParse(proof).success) return false;
  const attribution = commitContract.writeSafety.attemptAttribution;
  if (attribution === undefined) return transactionId !== undefined;
  const attempt = { writeAttemptId: intent.currentAttemptId, generation: intent.generation, fencedAt: intent.fencedAt,
    bindingProofDigest: intent.bindingProofDigest };
  return Reflect.apply(attribution, undefined, [{ input: commitInput, proof, attempt }]) === true;
}

function presentAuthority(input: InlineRecoveryInput, proof: unknown) {
  const { commitContract, intent, savedAnswer, absenceOperator } = input;
  const plainCheck = intent.status === "parked" && intent.recheck !== undefined && absenceOperator === undefined && savedAnswer !== true;
  if (plainCheck) return undefined;
  if (provesOriginalAttempt(input, proof)) return "recovery-probe" as const;
  if (commitContract.writeSafety.attemptAttribution !== undefined || (intent.status === "parked" && intent.recheck?.transactionId !== undefined)) return undefined;
  return savedAnswer === true && intent.status === "parked" && intent.recheck !== undefined
    && commitContract.writeSafety.savedRecovery !== undefined ? "operator-attestation" as const : undefined;
}

function readPresentProof(input: InlineRecoveryInput, verdict: PresentVerdict) {
  const { commitContract, intent } = input;
  const proof = proofFromPresentProbe(input, verdict, intent);
  const outputRaw: unknown = Reflect.apply(commitContract.writeSafety.completion.outputFromProof, undefined, [proof]);
  const proofValue: JsonValue = JsonValueSchema.parse(proof);
  const outputValue: JsonValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
  return { proofValue, outputValue, proofSource: presentAuthority(input, proof) };
}

async function settlePresent(
  settlement: Settlement,
  input: InlineRecoveryInput,
  verdict: PresentVerdict,
  observedRunVersion: number,
) {
  const { context, commitContract, intent } = input;
  const park = (parkCode: WriteIntentParkCode, message: string, reason: WriteAuthorityReason, cause?: unknown) =>
    settlement.parkAfterFence({ context, failure: new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId,
      generation: intent.generation, intentVersion: intent.version, parkCode, message, authorityReason: reason, cause }) });
  let present: ReturnType<typeof readPresentProof>;
  try {
    present = readPresentProof(input, verdict);
  } catch (error) {
    return park("present-proof-invalid", `recovery probe for ${commitContract.id} could not prove the requested write. The write remains parked.`,
      authorityReason(context.run, "inline-recovery-present-proof-schema-failure", "exception", error), error);
  }
  const { proofValue, outputValue, proofSource } = present;
  if (proofSource === undefined) {
    return park("unknown", `recovery probe for ${commitContract.id} found a matching result that is not tied to the original attempt. The write remains parked.`,
      authorityReason(context.run, "inline-recovery-unknown", "proof", proofValue));
  }
  if (!isFreshOccurrenceProof(intent, context.run.envelope, {
    schemaHash: deriveSchemaHash(commitContract.writeSafety.completion.proofSchema, "output"), value: proofValue,
  })) {
    return park("unknown", "Earlier receipt cannot settle the new write occurrence",
      authorityReason(context.run, "recovery-probe-unknown", "proof", proofValue));
  }
  try {
    const settled = await settlement.settleVerified({ context, intent, proofSource, proofValue, outputValue, observedRunVersion });
    return { disposition: "committed" as const, proofSource, output: settled.output.value, proof: settled.proof.value };
  } catch (error) {
    if (error instanceof SavedAnswerRefusedError) {
      return park("ambiguous", error.message, authorityReason(context.run, "inline-recovery-ambiguous", "proof", proofValue), error);
    }
    if (error instanceof PostFenceWriteFailure) return settlement.parkAfterFence({ context, failure: error });
    throw error;
  }
}

async function settleConfirmedAbsence(deps: RecoveryDeps, settlement: Settlement, input: ConfirmedAbsence) {
  const { context, intent, absenceOperator, recheck, verdict, resolvedAt, probeCompletedAt, observedRunVersion } = input;
  try {
    const resolved = deps.authority.writes.settleResolvedParkedAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      expectedIntentVersion: intent.version, observedRunVersion, claim: context.claim,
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
    return settlement.parkAfterFence({ context, failure: new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      intentVersion: intent.version, parkCode: "unknown", message: "The read found the write absent, but Relay could not record the result",
      authorityReason: authorityReason(context.run, "negative-settlement-inconsistent-evidence", "settlement", authorityExceptionDetail(error)),
      cause: error }) });
  }
}

function parkUncertainRead(
  settlement: Settlement,
  input: InlineRecoveryInput,
  verdict: Exclude<RuntimeProbeVerdict, PresentVerdict>,
): Promise<never> {
  const { context, commitContract, intent, absenceOperator } = input;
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
  return settlement.parkAfterFence({ context, failure });
}

function validateRecoveryTarget({ absenceOperator, commitContract, recheckKeyDigest, intent }: InlineRecoveryInput) {
  if (absenceOperator !== undefined && commitContract.writeSafety.idempotency.recoveryAbsence.kind === "unprovable") {
    throw new Error(commitContract.writeSafety.idempotency.recoveryAbsence.reason);
  }
  if (recheckKeyDigest !== undefined && recheckKeyDigest !== intent.idempotencyKeyDigest) {
    const drift = new Error("parked-write-recheck-target-drift");
    throw absenceOperator === undefined ? drift : new OriginalInputUnconfirmedError(drift);
  }
}

function requireReadOwner(repositories: RecoveryDeps["authority"]["authority"], { context }: InlineRecoveryInput) {
  context.signal.throwIfAborted();
  const run = repositories.runs.get(context.run.envelope.runId);
  const held = run === undefined ? undefined : runClaim(run);
  if (run?.lifecycle.state !== "running" || held?.workerId !== context.claim.workerId
    || held.claimGeneration !== context.claim.claimGeneration) {
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  }
  if (run.cancelRequested === true) throw new Error("write-recovery-read-cancelled");
  return run;
}

function bindAttemptingRead(
  repositories: RecoveryDeps["authority"]["authority"], input: InlineRecoveryInput, run: WriteSequencerContext["run"],
) {
  const { context, commitContract, intent } = input;
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  const binding = intent.bindingProof;
  if (intent.taskId !== commitContract.id
    || binding.afterPrepareSpanPath !== `${run.envelope.traceId}/${context.node.id}/prepare`
    || binding.taskId !== intent.taskId || binding.runId !== intent.runId || binding.attempt !== intent.runAttempt
    || !matchesOriginalAttempt(intent, attempt)) {
    throw new Error("write-recovery-original-attempt-mismatch");
  }
  return bindOriginalInput(repositories, input, run);
}

function bindOriginalInput(
  repositories: RecoveryDeps["authority"]["authority"], input: InlineRecoveryInput, run: WriteSequencerContext["run"],
) {
  const { context, intent } = input;
  try {
    const retained = rebuildCommitInput(repositories, context.descriptor, context.node, { run, intent, originalAttempt: true,
      ...(input.savedAnswer === true ? { arm: "operator-confirmed-saved" } : {}) });
    if (canonicalJsonStringify(retained) !== canonicalJsonStringify(input.commitInput)) {
      throw new Error("write-recovery-original-input-mismatch");
    }
    return retained;
  } catch (cause) {
    throw new OriginalInputUnconfirmedError(cause);
  }
}

function matchesOriginalAttempt(intent: OwnIntent, attempt: WriteAttemptRecord | undefined) {
  const { bindingProof, bindingProofDigest } = intent;
  return attempt?.outcome.state === "attempting" && attempt.writeAttemptId === intent.currentAttemptId
    && attempt.writeIntentId === intent.writeIntentId
    && attempt.runId === intent.runId && attempt.runAttempt === intent.runAttempt && attempt.generation === intent.generation
    && attempt.fencedAt === intent.fencedAt && attempt.leaseId === bindingProof.leaseId
    && attempt.bindingProofDigest === bindingProofDigest
    && deriveWriteBindingProofDigest(attempt.bindingProof) === bindingProofDigest
    && deriveWriteBindingProofDigest(bindingProof) === bindingProofDigest;
}

async function readOriginalAttempt(
  repositories: RecoveryDeps["authority"]["authority"], probe: RecoveryServices["probe"], input: InlineRecoveryInput,
) {
  const { context, commitContract, commitInput, intent, savedAnswer, absenceOperator } = input;
  const recheck = intent.status === "parked" ? intent.recheck : undefined;
  validateRecoveryTarget(input);
  const run = requireReadOwner(repositories, input);
  if (intent.status === "parked" && savedAnswer === true) {
    const refusal = savedAnswerFenceRefusal({ writeSafety: commitContract.writeSafety, intent, probePolicy: context.node.probePolicy,
      sourceBound: run.envelope.sourceBound !== undefined });
    if (refusal !== undefined) throw new SavedAnswerRefusedError(refusal);
  }
  const boundInput = intent.status === "attempting" ? bindAttemptingRead(repositories, input, run)
    : absenceOperator !== undefined || savedAnswer === true
      ? bindOriginalInput(repositories, input, run) : commitInput;
  const verdict = await probe.runLiveProbe({ context, commitContract, commitInput: boundInput,
    ...(absenceOperator === undefined && recheck !== undefined ? { recheck } : {}) });
  const observed = requireReadOwner(repositories, input);
  return { verdict, observedRunVersion: observed.version };
}

function unreadMessage({ commitContract, absenceOperator }: InlineRecoveryInput, error: unknown) {
  if (error instanceof OriginalInputUnconfirmedError) {
    return absenceOperator === undefined ? error.message : notSavedHoldMessage(commitContract.id, false);
  }
  return error instanceof SavedAnswerRefusedError ? error.message
    : `recovery probe for ${commitContract.id} failed; the target state remains unknown`;
}

export async function recoverOwnIntent(deps: RecoveryDeps, services: RecoveryServices, input: InlineRecoveryInput) {
  const { context, commitContract, intent, absenceOperator } = input;
  const { settlement } = services;
  const recheck = intent.status === "parked" ? intent.recheck : undefined;
  let read: Awaited<ReturnType<typeof readOriginalAttempt>>;
  let probeCompletedAt: number;
  try {
    read = await readOriginalAttempt(deps.authority.authority, services.probe, input);
    probeCompletedAt = deps.clock.monotonicMs();
  } catch (error) {
    rethrowIfOwnerLost(error);
    const failure = new PostFenceWriteFailure({
      writeIntentId: intent.writeIntentId,
      generation: intent.generation,
      intentVersion: intent.version,
      parkCode: "unknown",
      message: unreadMessage(input, error),
      authorityReason: authorityReason(context.run, "inline-recovery-probe-exception", "exception", error),
      cause: error,
    });
    return settlement.parkAfterFence({ context, failure });
  }
  const { verdict, observedRunVersion } = read;
  if (verdict.state === "present") return settlePresent(settlement, input, verdict, observedRunVersion);
  if (verdict.state === "absent" && commitContract.writeSafety.idempotency.recoveryAbsence.kind !== "unprovable"
    && intent.status === "parked" && recheck !== undefined && absenceOperator !== undefined) {
    context.signal.throwIfAborted();
    const resolvedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
    if (context.run.envelope.buildId === currentBuildId() && isFreshParkedWriteAbsence(intent, verdict.evidence, resolvedAt)) {
      return settleConfirmedAbsence(deps, settlement, { context, intent, absenceOperator, recheck, verdict, resolvedAt, probeCompletedAt, observedRunVersion });
    }
  }
  return parkUncertainRead(settlement, input, verdict);
}
