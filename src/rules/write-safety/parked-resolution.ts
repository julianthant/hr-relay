import type { AnyCommitTaskContract } from "../../models/task/task-contract.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../models/run/worker-control.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, type AbsentEvidence, type ParkedWriteResolutionBinding, type WriteAttemptRecord, type WriteIntentRecord } from "./write-safety.js";
import { CommandAuditRecordSchema, type CommandRequest } from "../commands/commands.js";
import { parseCommand } from "../commands/parse-command.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../identity/ids.js";
import { sha256Hex } from "../validation/sha256.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";

export const SAVED_BUILD_CHANGED_MESSAGE = "Saved cannot confirm a write parked by an earlier Relay build.";

export class ParkedWriteAuditMismatchError extends Error {}

export function isCurrentWriteAttempt(intent: Extract<WriteIntentRecord, { status: "parked" | "retryable" }>, attempt: WriteAttemptRecord): boolean {
  return attempt.writeAttemptId === intent.currentAttemptId && attempt.writeIntentId === intent.writeIntentId
    && attempt.generation === intent.generation && attempt.runId === intent.runId && attempt.runAttempt === intent.runAttempt
    && attempt.bindingProofDigest === intent.bindingProofDigest && attempt.fencedAt === intent.fencedAt
    && canonicalJsonStringify(attempt.bindingProof) === canonicalJsonStringify(intent.bindingProof);
}

export function authenticateParkedWriteRecheck(intentInput: unknown, attemptInput: unknown, commandInput: unknown, auditInput: unknown) {
  const intent = WriteIntentRecordSchema.parse(intentInput);
  const attempt = WriteAttemptRecordSchema.parse(attemptInput);
  const command = parseCommand(commandInput);
  const audit = CommandAuditRecordSchema.parse(auditInput);
  if (intent.status !== "parked" || intent.recheck === undefined || command.family !== "run"
    || (command.type !== "recheck-write" && command.type !== "resolve-write-absent" && command.type !== "fail-read-back")
    || attempt.outcome.state !== "parked") throw new ParkedWriteAuditMismatchError("parked-write-recheck-authentication-missing");
  const request = intent.recheck;
  const auditMismatch = () =>
    canonicalJsonStringify(audit.writeResolution) !== canonicalJsonStringify(intent)
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)
      || command.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || request.commandId !== command.commandId || request.auditId !== audit.auditId
      || request.requestedAt !== audit.completedAt || intent.updatedAt !== request.requestedAt
      || request.expectedRunVersion !== command.target.expectedVersion
      || request.transactionId !== (command.type === "recheck-write" ? command.payload.transactionId : undefined);
  const targetMismatch = () =>
    command.target.runId !== intent.runId || command.target.writeIntentId !== intent.writeIntentId
      || command.target.intentGeneration !== intent.generation || command.target.writeAttemptId !== intent.currentAttemptId
      || command.target.bindingProofDigest !== intent.bindingProofDigest || command.payload.occurrenceKeyDigest !== intent.idempotencyKeyDigest;
  if (auditMismatch() || targetMismatch() || !isCurrentWriteAttempt(intent, attempt)) throw new ParkedWriteAuditMismatchError("parked-write-recheck-binding-mismatch");
  const verifyCancelled = () => {
    if (audit.cancelledSave === undefined) throw new ParkedWriteAuditMismatchError("cancelled-save-audit-missing");
    const { before, attemptDigest } = audit.cancelledSave;
    if (command.type === "fail-read-back" || audit.result.state !== "applied" || audit.result.commandId !== command.commandId
      || audit.result.affectedTargets.length !== 1 || audit.result.affectedTargets[0]?.family !== "run"
      || audit.result.affectedTargets[0].runId !== intent.runId || audit.versionChanges.length !== 0
      || attemptDigest !== sha256Hex(canonicalJsonStringify(attempt))
      || canonicalJsonStringify({ ...before, updatedAt: request.requestedAt, recheck: request }) !== canonicalJsonStringify(intent)) {
      throw new ParkedWriteAuditMismatchError("cancelled-save-audit-mismatch");
    }
  };
  if (audit.cancelledSave === undefined) authenticateResult(audit, intent.runId, command.commandId, request.expectedRunVersion);
  else verifyCancelled();
  return { intent, attempt, command, audit };
}

export function isRunningParkedCheck(check: CommandRequest, writeAttemptId: string, now: string): boolean {
  return check.family === "worker-browser" && check.type === "check-parked-write" && check.target.writeAttemptId === writeAttemptId
    && Date.parse(now) - Date.parse(check.requestedAt) < WORKER_REQUEST_DEADLINE_MS;
}

export function confirmsSavedWrite(command: CommandRequest): boolean {
  return command.family === "run" && command.type === "recheck-write" && command.payload.operatorConfirmedSaved === true;
}

export function isFreshParkedWriteAbsence(intent: Extract<WriteIntentRecord, { status: "parked" }>, evidence: AbsentEvidence, resolvedAt: string): boolean {
  const observedAt = Date.parse(evidence.observedAt);
  return intent.recheck !== undefined && evidence.idempotencyKeyDigest === intent.idempotencyKeyDigest
    && observedAt >= Date.parse(intent.recheck.requestedAt) && observedAt >= Date.parse(intent.fencedAt)
    && observedAt <= Date.parse(resolvedAt);
}

function authenticateResult(audit: ReturnType<typeof CommandAuditRecordSchema.parse>, runId: string, commandId: string, version: number) {
  if (audit.result.state !== "applied" || audit.result.commandId !== commandId
    || audit.result.affectedTargets.length !== 1 || audit.result.affectedTargets[0]?.family !== "run"
    || audit.result.affectedTargets[0].runId !== runId || audit.versionChanges.length !== 1
    || audit.versionChanges[0]?.target.family !== "run" || audit.versionChanges[0].target.runId !== runId
    || Number(audit.versionChanges[0].before) !== version || Number(audit.versionChanges[0].after) !== version + 1) {
    throw new ParkedWriteAuditMismatchError("parked-write-resolution-audit-result-mismatch");
  }
}

export function authenticateParkedWriteResolution(intentInput: unknown, attemptInput: unknown, commandInput: unknown, auditInput: unknown) {
  const intent = WriteIntentRecordSchema.parse(intentInput);
  const attempt = WriteAttemptRecordSchema.parse(attemptInput);
  const command = parseCommand(commandInput);
  const audit = CommandAuditRecordSchema.parse(auditInput);
  if ((intent.status !== "committed" && intent.status !== "retryable") || intent.resolution === undefined
    || attempt.outcome.state !== "parked" || command.family !== "run"
    || (command.type !== "recheck-write" && command.type !== "resolve-write-absent")) throw new Error("parked-write-resolution-authentication-missing");
  const binding = intent.resolution;
  const verifyAcknowledgement = () => {
    if (command.type !== "resolve-write-absent" || canonicalJsonStringify(audit.writeResolution) !== canonicalJsonStringify(intent)) throw new Error("parked-write-resolution-audit-acknowledgement-mismatch");
    const auditMismatch = () =>
      binding.commandId !== command.commandId || binding.auditId !== audit.auditId
        || command.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || audit.completedAt !== binding.resolvedAt
        || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)
        || command.target.runId !== binding.runId || command.target.expectedVersion !== binding.expectedRunVersion
        || command.target.writeIntentId !== binding.writeIntentId || command.target.intentGeneration !== binding.generation
        || command.target.writeAttemptId !== binding.writeAttemptId || command.target.bindingProofDigest !== binding.bindingProofDigest
        || command.payload.occurrenceKeyDigest !== binding.idempotencyKeyDigest;
    const attemptMismatch = () =>
      attempt.writeAttemptId !== binding.writeAttemptId || attempt.writeIntentId !== binding.writeIntentId
        || attempt.generation !== binding.generation || attempt.bindingProofDigest !== binding.bindingProofDigest
        || attempt.runId !== binding.runId || attempt.runAttempt !== binding.runAttempt
        || attempt.fencedAt !== intent.fencedAt || canonicalJsonStringify(attempt.bindingProof) !== canonicalJsonStringify(intent.bindingProof)
        || intent.updatedAt !== binding.resolvedAt;
    if (auditMismatch() || attemptMismatch()) throw new Error("parked-write-resolution-binding-mismatch");
    authenticateResult(audit, binding.runId, binding.commandId, binding.expectedRunVersion);
    if (intent.status !== "retryable" || binding.decision !== "absent" || intent.settlement.state !== "operator-confirmed-absent"
      || intent.resolvedAt !== binding.resolvedAt || intent.settlement.operator !== command.requestedBy
      || intent.settlement.confirmedAt !== binding.resolvedAt) throw new Error("parked-write-resolution-absence-proof-mismatch");
  };
  if (audit.writeResolution?.status === "parked") {
    verifyRecheck({ intent, binding, command }, authenticateParkedWriteRecheck(audit.writeResolution, attempt, command, audit).intent);
  } else {
    verifyAcknowledgement();
  }
  return { intent, attempt, command, audit };
}

function verifyRecheck(
  { intent, binding, command }: Pick<ReturnType<typeof authenticateParkedWriteResolution>, "intent" | "command"> & {
    binding: ParkedWriteResolutionBinding;
  },
  requested: Extract<WriteIntentRecord, { status: "parked" }>,
): void {
  if (requested.recheck === undefined) throw new Error("parked-write-recheck-authentication-missing");
  if (binding.commandId !== requested.recheck.commandId
    || binding.auditId !== requested.recheck.auditId || binding.expectedRunVersion !== requested.recheck.expectedRunVersion
    || Date.parse(binding.resolvedAt) < Date.parse(requested.recheck.requestedAt)) throw new Error("parked-write-recheck-settlement-mismatch");
  const { parkedCode: _code, message: _message, authorityReason: _reason, recheck: _recheck, ...base } = requested;
  const absenceMismatch = () =>
    intent.status === "retryable" && (command.type !== "resolve-write-absent"
    || intent.settlement.state !== "operator-confirmed-absent" || intent.settlement.operator !== command.requestedBy
    || intent.settlement.writeIntentId !== intent.writeIntentId || intent.settlement.generation !== intent.generation
    || intent.settlement.confirmedAt !== binding.resolvedAt || intent.settlement.evidence === undefined
    || !isFreshParkedWriteAbsence(requested, intent.settlement.evidence, binding.resolvedAt));
  if (absenceMismatch()) {
    throw new Error("parked-write-resolution-absence-proof-mismatch");
  }
  const expected = { ...base, version: requested.version + 1, updatedAt: binding.resolvedAt, resolution: binding,
    ...(intent.status === "committed"
      ? { status: "committed", completionProof: intent.completionProof, confirmedAt: binding.resolvedAt }
      : { status: "retryable", settlement: intent.settlement, resolvedAt: binding.resolvedAt }) };
  if (canonicalJsonStringify(intent) !== canonicalJsonStringify(expected)) throw new Error("parked-write-recheck-settlement-mismatch");
}

export function authenticateAuditedParkedWriteResolution(attempt: unknown, command: unknown, auditInput: unknown) {
  const audit = CommandAuditRecordSchema.parse(auditInput);
  if (audit.writeResolution?.status === "parked") return authenticateParkedWriteRecheck(audit.writeResolution, attempt, command, audit);
  return authenticateParkedWriteResolution(audit.writeResolution, attempt, command, audit);
}

export function acceptsRecheckTransactionId(completion: AnyCommitTaskContract["writeSafety"]["completion"]): boolean {
  return completion.kind !== "receipt" && completion.verify.taskId === "ucpath/verify-termination";
}

export function manualUpload(completion: AnyCommitTaskContract["writeSafety"]["completion"]) {
  return completion.kind === "upload-verify" ? completion.unverifiableByPage : undefined;
}

export function savedAnswerFenceRefusal({ writeSafety, intent, probePolicy, sourceBound }: Readonly<{
  writeSafety: AnyCommitTaskContract["writeSafety"];
  intent: Extract<WriteIntentRecord, { status: "parked" }>;
  probePolicy: string;
  sourceBound: boolean;
}>): string | undefined {
  const manual = intent.taskId === "servicenow/submit-inquiry" && manualUpload(writeSafety.completion) !== undefined;
  if (!manual && writeSafety.attemptAttribution === undefined && writeSafety.savedRecovery === undefined
    && !acceptsRecheckTransactionId(writeSafety.completion)) return "Relay cannot confirm this write from its read.";
  if (intent.occurrence !== undefined) return "This is an authorized repeat, so the record could be from an earlier write.";
  if (sourceBound) return "This run is a source-bound repeat, so the record could be from an earlier write.";
  if (intent.generation !== 1) return "The write was fenced again after an earlier attempt.";
  if (!manual && probePolicy !== "always") return "The original attempt could start without a complete pre-write read.";
  return undefined;
}
