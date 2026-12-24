import { z } from "zod";
import { RecoveryActivitySchema } from "../../../../models/run/recovery-activity.js";
import { timelineCheckpointReference } from "../../../../models/events/timeline.js";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import { localDatePart } from "../../../../rules/time/clock.js";
import { confirmsSavedWrite } from "../../../../rules/write-safety/parked-resolution.js";
import { OperatorAbsenceResolutionSchema } from "../../../../rules/write-safety/negative-settlement.js";
import { ParkedWriteResolutionBindingSchema, WriteIntentRecordSchema } from "../../../../rules/write-safety/write-safety.js";
import { answerActivityId, answerEndId, cancelledSave, liveAnswer, saveDigest } from "../cancelled-save.js";
import { AtomicWriteCommitInputSchema } from "../write-commit-contracts.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { WriteConfirmationConnection } from "./write-confirmations.js";

const AnswerSchema = z.strictObject({
  activity: RecoveryActivitySchema,
  proof: z.discriminatedUnion("decision", [
    z.strictObject({ decision: z.literal("present"), commit: AtomicWriteCommitInputSchema, checkpoint: RunCheckpointRecordSchema }),
    z.strictObject({ decision: z.literal("absent"), settlement: OperatorAbsenceResolutionSchema.required({ evidence: true }) }),
  ]),
});
type Answer = z.infer<typeof AnswerSchema>;
type Present = Extract<Answer["proof"], { decision: "present" }>;

function requireClaim(repositories: AuthorityRepositories, activity: Answer["activity"], now: string) {
  const claim = activity.cancelledSave;
  const run = repositories.runs.get(activity.runId);
  const saved = run === undefined ? undefined : cancelledSave(repositories, run);
  if (claim === undefined || run === undefined || saved === undefined) throw new Error("cancelled-save-owner-lost");
  const answer = liveAnswer(repositories, run, saved.intent, now);
  const opened = repositories.timelineEvents.get(activity.activityId);
  const worker = repositories.workerSlots.get(claim.workerId);
  if (answer === undefined || answer.command.commandId !== claim.commandId || answer.audit.auditId !== claim.auditId
    || claim.runVersion !== run.version || claim.auditDigest !== saveDigest(answer.audit)
    || worker?.retiredAt !== null || worker.workflow !== run.envelope.workflow || worker.paused
    || activity.activityId !== answerActivityId(claim.commandId) || activity.operation !== "parked-write-check"
    || activity.workflow !== run.envelope.workflow || activity.traceId !== run.envelope.traceId || activity.attempt !== run.envelope.attempt
    || activity.writeAttemptId !== saved.intent.currentAttemptId || activity.writeIntentId !== saved.intent.writeIntentId
    || activity.generation !== saved.intent.generation || activity.nodeId !== answer.recheck.nodeId
    || Date.parse(activity.openedAt) < Date.parse(answer.audit.completedAt) || Date.parse(activity.openedAt) > Date.parse(now)
    || opened?.payload.kind !== "recovery-activity-started" || saveDigest(opened.payload) !== saveDigest({ ...activity, kind: "recovery-activity-started" })) {
    throw new Error("cancelled-save-claim-lost");
  }
  const original = answer.audit.cancelledSave;
  if (original === undefined || saveDigest(repositories.evidenceReceipts.findByRun(activity.runId) ?? null) !== original.receiptDigest
    || saveDigest(repositories.writeAttempts.listByIntent(activity.writeIntentId)) !== original.attemptsDigest) throw new Error("cancelled-save-original-mismatch");
  return answer;
}

function settlementRecord(answer: ReturnType<typeof requireClaim>, { activity, proof }: Answer) {
  const { before, recheck, command } = answer;
  const resolvedAt = proof.decision === "present" ? proof.commit.confirmedAt : proof.settlement.confirmedAt;
  if (proof.decision === "present" ? !confirmsSavedWrite(command) || proof.commit.outcome.disposition !== "committed"
    || proof.commit.outcome.proofSource === "normal-output" : command.type !== "resolve-write-absent"
    || Date.parse(proof.settlement.evidence.observedAt) < Date.parse(activity.openedAt)) throw new Error("cancelled-save-proof-mismatch");
  const resolution = ParkedWriteResolutionBindingSchema.parse({
    commandId: recheck.commandId, auditId: recheck.auditId, expectedRunVersion: recheck.expectedRunVersion,
    runId: before.runId, runAttempt: before.runAttempt, writeIntentId: before.writeIntentId, writeAttemptId: before.currentAttemptId,
    generation: before.generation, bindingProofDigest: before.bindingProofDigest, idempotencyKeyDigest: before.idempotencyKeyDigest,
    decision: proof.decision, resolvedAt,
  });
  const { parkedCode: _code, message: _message, authorityReason: _reason, ...base } = before;
  const after = WriteIntentRecordSchema.parse({ ...base, version: before.version + 1, updatedAt: resolvedAt, resolution,
    ...(proof.decision === "present" ? { status: "committed", confirmedAt: resolvedAt, completionProof: proof.commit.completionProof }
      : { status: "retryable", resolvedAt, settlement: proof.settlement }) });
  const evidence = { after, proofDigest: saveDigest(proof.decision === "present" ? proof.commit.completionProof : proof.settlement.evidence),
    ...(proof.decision === "present" ? { checkpoint: timelineCheckpointReference(proof.checkpoint), checkpointDigest: saveDigest(proof.checkpoint) } : {}) };
  return { ...evidence, digest: saveDigest({ activity, evidence }) };
}

export function settleCancelledSave(connection: WriteConfirmationConnection, repositories: AuthorityRepositories, input: unknown,
  publish: (answer: ReturnType<typeof requireClaim>, proof: Present, after: ReturnType<typeof settlementRecord>["after"]) => void) {
  const parsed = AnswerSchema.parse(input);
  const { activity, proof } = parsed;
  const now = connection.now();
  const answer = requireClaim(repositories, activity, now);
  const settlement = settlementRecord(answer, parsed);
  const { after } = settlement;
  if (Date.parse(after.updatedAt) < Date.parse(activity.openedAt) || Date.parse(after.updatedAt) > Date.parse(now)) throw new Error("cancelled-save-proof-time");
  if ((after.status !== "retryable" && after.status !== "committed") || after.resolution === undefined) throw new Error("cancelled-save-resolution-missing");
  const { before } = answer;
  const transition = connection.rows.transitionWrite(before.writeIntentId, { generation: before.generation, version: before.version },
    { type: proof.decision === "present" ? "resolve-present" : "resolve-absent", resolution: after.resolution });
  if (transition.status !== after.status || saveDigest(transition.intent) !== saveDigest(before)) throw new Error("cancelled-save-transition-mismatch");
  connection.authenticateStoredResolution(after);
  if (proof.decision === "present") publish(answer, proof, after);
  else connection.rows.replaceIntent(after);
  if (saveDigest(connection.rows.requireAttempt(answer.before.currentAttemptId)) !== saveDigest(answer.attempt)) throw new Error("cancelled-save-attempt-changed");
  const result = repositories.timelineEvents.append({
    schemaVersion: 1, eventId: answerEndId(answer.command.commandId), workflow: activity.workflow,
    scope: { kind: "run", runId: activity.runId }, occurredAt: now, recordedAt: now, retentionDate: localDatePart(new Date(now)),
    payload: { kind: "recovery-activity-ended", ...activity, endedAt: now, settlement }, source: { kind: "native" },
  });
  if (result.state !== "inserted") throw new Error("cancelled-save-settlement-duplicate");
}
