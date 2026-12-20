import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { hasProtectedTransactionInput } from "../../../../models/write-safety/protected-input.js";
import { IsoInstantSchema, type ActorId, type IsoInstant } from "../../../../rules/identity/ids.js";
import { idempotencyKeyDigestReference } from "../../../../rules/redaction/redaction.js";
import { JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { isFreshParkedWriteAbsence } from "../../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteIntentParkCode } from "../../../storage/sqlite/write-commit-contracts.js";
import { currentBuildId } from "../../build-id.js";
import type { WriteSequencerContext } from "../../execution/run-execution-write.js";
import { flushSettlementDiagnostics } from "../../execution/settlement-diagnostics.js";
import { isFreshOccurrenceProof } from "../../gates/repeat-proof.js";
import type { RuntimeProbeVerdict } from "../idempotency-probe.js";
import { parseMatchingProof, type createTransactionProbe } from "./transaction-probe.js";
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
}>;

async function settlePresent(
  settlement: Settlement,
  input: InlineRecoveryInput,
  verdict: PresentVerdict,
) {
  const { context, commitContract, intent } = input;
  const completion = commitContract.writeSafety.completion;
  let proofValue: JsonValue;
  let outputValue: JsonValue;
  try {
    const proofRaw: unknown = Reflect.apply(completion.proofFromPresentProbe, undefined, [verdict]);
    const proof = parseMatchingProof(input, proofRaw, intent);
    const outputRaw: unknown = Reflect.apply(completion.outputFromProof, undefined, [proof]);
    proofValue = JsonValueSchema.parse(proof);
    outputValue = JsonValueSchema.parse(commitContract.output.parse(outputRaw));
  } catch (error) {
    const failure = new PostFenceWriteFailure({
      writeIntentId: intent.writeIntentId,
      generation: intent.generation,
      intentVersion: intent.version,
      parkCode: "present-proof-invalid",
      message: `recovery probe for ${commitContract.id} could not prove the requested write. The write remains parked.`,
      authorityReason: authorityReason(context.run, "inline-recovery-present-proof-schema-failure", "exception", error),
      cause: error,
    });
    return settlement.parkAfterFence({ context, failure });
  }
  if (!isFreshOccurrenceProof(intent, context.run.envelope, {
    schemaHash: deriveSchemaHash(completion.proofSchema, "output"), value: proofValue,
  })) {
    const failure = new PostFenceWriteFailure({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      intentVersion: intent.version, parkCode: "unknown", message: "Earlier receipt cannot settle the new write occurrence",
      authorityReason: authorityReason(context.run, "recovery-probe-unknown", "proof", proofValue) });
    return settlement.parkAfterFence({ context, failure });
  }
  try {
    const settled = await settlement.settleVerified({ context, intent, proofSource: "recovery-probe", proofValue, outputValue });
    return { disposition: "committed" as const, proofSource: "recovery-probe", output: settled.output.value, proof: settled.proof.value };
  } catch (error) {
    if (error instanceof PostFenceWriteFailure) return settlement.parkAfterFence({ context, failure: error });
    throw error;
  }
}

async function settleConfirmedAbsence(deps: RecoveryDeps, settlement: Settlement, input: ConfirmedAbsence) {
  const { context, intent, absenceOperator, recheck, verdict, resolvedAt, probeCompletedAt } = input;
  try {
    const resolved = deps.authority.writes.settleResolvedParkedAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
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
  if (recheckKeyDigest !== undefined && recheckKeyDigest !== intent.idempotencyKeyDigest) throw new Error("parked-write-recheck-target-drift");
}

export async function recoverOwnIntent(deps: RecoveryDeps, services: RecoveryServices, input: InlineRecoveryInput) {
  const { context, commitContract, commitInput, intent, absenceOperator } = input;
  const { settlement } = services;
  const recheck = intent.status === "parked" ? intent.recheck : undefined;
  let verdict: RuntimeProbeVerdict;
  let probeCompletedAt: number;
  try {
    validateRecoveryTarget(input);
    verdict = await services.probe.runLiveProbe({ context, commitContract, commitInput,
      ...(absenceOperator === undefined && recheck !== undefined ? { recheck } : {}) });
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
    return settlement.parkAfterFence({ context, failure });
  }
  if (verdict.state === "present") return settlePresent(settlement, input, verdict);
  if (verdict.state === "absent" && commitContract.writeSafety.idempotency.recoveryAbsence.kind !== "unprovable"
    && intent.status === "parked" && recheck !== undefined && absenceOperator !== undefined) {
    context.signal.throwIfAborted();
    const resolvedAt = IsoInstantSchema.parse(deps.clock.now().toISOString());
    if (context.run.envelope.buildId === currentBuildId() && isFreshParkedWriteAbsence(intent, verdict.evidence, resolvedAt)) {
      return settleConfirmedAbsence(deps, settlement, { context, intent, absenceOperator, recheck, verdict, resolvedAt, probeCompletedAt });
    }
  }
  return parkUncertainRead(settlement, input, verdict);
}
