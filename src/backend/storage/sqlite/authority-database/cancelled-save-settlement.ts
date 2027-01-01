import { z } from "zod";
import { RecoveryActivitySchema } from "../../../../models/run/recovery-activity.js";
import { timelineCheckpointReference } from "../../../../models/events/timeline.js";
import { RunCheckpointRecordSchema } from "../../../../models/workflow/checkpoint.js";
import { localDatePart } from "../../../../rules/time/clock.js";
import { confirmsSavedWrite } from "../../../../rules/write-safety/parked-resolution.js";
import { OperatorAbsenceResolutionSchema } from "../../../../rules/write-safety/negative-settlement.js";
import { ParkedWriteResolutionBindingSchema, WriteIntentRecordSchema } from "../../../../rules/write-safety/write-safety.js";
import { answerActivityId, answerEndId, cancelledSave, authenticateAnswer, saveDigest } from "../cancelled-save.js";
import { authenticateDescendantHome } from "../delegation-authority.js";
import { AtomicWriteCommitInputSchema } from "../write-commit-contracts.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../../models/run/worker-control.js";
import type { WriteEvent } from "../../../../rules/write-safety/write-transitions.js";
import type { WriteIntentRecord, WriteAttemptRecord } from "../../../../rules/write-safety/write-safety.js";
import type { CommandAuditRecord } from "../../../../rules/commands/commands.js";
import type { applyWriteTransition } from "../write-commit-contracts.js";

interface SettlementConnection {
  now(): string;
  readAudit(id: string): CommandAuditRecord | undefined;
  authenticateStoredResolution(intent: WriteIntentRecord): void;
  rows: {
    transitionWrite(id: string, expected: { generation: number; version: number },
      event: Extract<WriteEvent, { type: "resolve-present" | "resolve-absent" }>): ReturnType<typeof applyWriteTransition>;
    replaceIntent(record: WriteIntentRecord): void;
    requireAttempt(id: string): WriteAttemptRecord;
  };
}

const AnswerSchema = z.strictObject({
  activity: RecoveryActivitySchema,
  proof: z.discriminatedUnion("decision", [
    z.strictObject({ decision: z.literal("present"), commit: AtomicWriteCommitInputSchema, checkpoint: RunCheckpointRecordSchema }),
    z.strictObject({ decision: z.literal("absent"), settlement: OperatorAbsenceResolutionSchema.required({ evidence: true }) }),
  ]),
});
type Answer = z.infer<typeof AnswerSchema>;
type Present = Extract<Answer["proof"], { decision: "present" }>;

function claimLost(input: Readonly<{
  repositories: AuthorityRepositories;
  answer: ReturnType<typeof authenticateAnswer>;
  claim: NonNullable<Answer["activity"]["cancelledSave"]>;
  worker: ReturnType<AuthorityRepositories["workerSlots"]["get"]>;
  run: NonNullable<ReturnType<AuthorityRepositories["runs"]["get"]>>;
}>) {
  const { repositories, answer, claim, worker, run } = input;
  return answer.command.commandId !== claim.commandId || answer.audit.auditId !== claim.auditId
    || claim.runVersion !== answer.recheck.expectedRunVersion || claim.auditDigest !== saveDigest(answer.audit)
    || worker === undefined || worker.retiredAt !== null || worker.paused
    || !authenticateDescendantHome(repositories, run, worker.workflow);
}

function requireClaim(repositories: AuthorityRepositories, activity: Answer["activity"], now: string, connection: SettlementConnection) {
  const claim = activity.cancelledSave;
  const run = repositories.runs.get(activity.runId);
  const saved = run === undefined ? undefined : cancelledSave(repositories, run);
  if (claim === undefined || run === undefined || saved === undefined) throw new Error("cancelled-save-owner-lost");
  const audit = connection.readAudit(claim.auditId);
  if (repositories.timelineEvents.get(answerEndId(claim.commandId)) !== undefined) throw new Error("cancelled-save-claim-ended");
  if (audit === undefined || Date.parse(now) - Date.parse(activity.openedAt) >= WORKER_REQUEST_DEADLINE_MS) throw new Error("cancelled-save-claim-expired");
  const answer = authenticateAnswer(repositories, run, saved.intent, audit);
  const opened = repositories.timelineEvents.get(activity.activityId);
  const worker = repositories.workerSlots.get(claim.workerId);
  if (claimLost({ repositories, answer, claim, worker, run })) throw new Error("cancelled-save-claim-lost");
  const lostActivity = () => activity.activityId !== answerActivityId(claim.commandId) || activity.operation !== "parked-write-check"
    || activity.workflow !== run.envelope.workflow || activity.traceId !== run.envelope.traceId || activity.attempt !== run.envelope.attempt
    || activity.writeAttemptId !== saved.intent.currentAttemptId || activity.writeIntentId !== saved.intent.writeIntentId
    || activity.generation !== saved.intent.generation || activity.nodeId !== answer.recheck.nodeId
    || Date.parse(activity.openedAt) < Date.parse(answer.audit.completedAt) || Date.parse(activity.openedAt) > Date.parse(now)
    || opened?.payload.kind !== "recovery-activity-started" || saveDigest(opened.payload) !== saveDigest({ ...activity, kind: "recovery-activity-started" });
  if (lostActivity()) {
    throw new Error("cancelled-save-claim-lost");
  }
  verifyOriginal(repositories, activity, answer.audit);
  return answer;
}

function verifyOriginal(repositories: AuthorityRepositories, activity: Answer["activity"], audit: CommandAuditRecord) {
  const original = audit.cancelledSave;
  if (original === undefined || saveDigest(repositories.evidenceReceipts.findByRun(activity.runId) ?? null) !== original.receiptDigest
    || saveDigest(repositories.writeAttempts.listByIntent(activity.writeIntentId)) !== original.attemptsDigest) throw new Error("cancelled-save-original-mismatch");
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

export function settleCancelledSave(connection: SettlementConnection, repositories: AuthorityRepositories, input: unknown,
  publish: (answer: ReturnType<typeof requireClaim>, proof: Present, after: ReturnType<typeof settlementRecord>["after"]) => void) {
  const parsed = AnswerSchema.parse(input);
  const { activity, proof } = parsed;
  const now = connection.now();
  const answer = requireClaim(repositories, activity, now, connection);
  const settlement = settlementRecord(answer, parsed);
  const { after } = settlement;
  if (Date.parse(after.updatedAt) < Date.parse(activity.openedAt) || Date.parse(after.updatedAt) > Date.parse(now)) throw new Error("cancelled-save-proof-time");
  if ((after.status !== "retryable" && after.status !== "committed") || after.resolution === undefined) throw new Error("cancelled-save-resolution-missing");
  const { before } = answer;
  const transition = connection.rows.transitionWrite(before.writeIntentId, { generation: before.generation, version: before.version },
    proof.decision === "present" ? { type: "resolve-present", resolution: { ...after.resolution, decision: proof.decision } }
      : { type: "resolve-absent", resolution: { ...after.resolution, decision: proof.decision } });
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
