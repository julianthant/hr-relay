import type { RunRecord } from "../../../models/run/record.js";
import { RecoveryActivitySchema } from "../../../models/run/recovery-activity.js";
import { timelineCheckpointReference, type TimelineEventRecord } from "../../../models/events/timeline.js";
import type { CommandAuditRecord } from "../../../rules/commands/commands.js";
import { authenticateParkedWriteResolution, confirmsSavedWrite } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { answerActivityId, answerEndId, authenticateAnswer, saveDigest } from "../../storage/sqlite/cancelled-save.js";

type CancelledAnswerAudit = (repositories: AuthorityRepositories, commandId: string) => CommandAuditRecord | undefined;

type End = Extract<TimelineEventRecord["payload"], { kind: "recovery-activity-ended" }>;
type Settlement = NonNullable<End["settlement"]>;
type Settled = Extract<WriteIntentRecord, { status: "committed" | "retryable" }>;

function retainedSettlement(repositories: AuthorityRepositories, run: RunRecord) {
  const found: End[] = [];
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId: run.envelope.runId, after, limit: 1000 });
    for (const { payload, eventId } of page) {
      if (payload.kind !== "recovery-activity-ended" || payload.settlement === undefined) continue;
      if (payload.cancelledSave === undefined || eventId !== answerEndId(payload.cancelledSave.commandId)) throw new Error("cancelled-save-foreign-event");
      found.push(payload);
    }
    const last = page.at(-1);
    if (last === undefined || page.length < 1000) break;
    after = last.cursor;
  }
  if (found.length > 1) throw new Error("cancelled-save-repeated-settlement");
  return found[0];
}

function currentIntentMismatch(current: WriteIntentRecord, after: Settled) {
  return current.status === "observed-present" || current.generation < after.generation
    || current.generation === after.generation && saveDigest(current) !== saveDigest(after)
    || current.generation > after.generation && after.status !== "retryable";
}

function verifyGeneration(repositories: AuthorityRepositories, after: Settled) {
  const current = repositories.writeIntents.get(after.writeIntentId);
  const attempts = repositories.writeAttempts.listByIntent(after.writeIntentId);
  if (current === undefined || current.status === "observed-present" || currentIntentMismatch(current, after)) {
    throw new Error("cancelled-save-current-intent-mismatch");
  }
  for (const key of ["workflowId", "itemId", "system", "taskId", "idempotencyKey", "idempotencyKeyDigest", "createdAt", "writeIntentId"] as const) {
    if (current[key] !== after[key]) throw new Error("cancelled-save-permanent-key-mismatch");
  }
  verifyChain(current, after, attempts);
  const last = attempts.at(-1);
  if (last?.writeAttemptId !== current.currentAttemptId || last.runId !== current.runId || last.runAttempt !== current.runAttempt
    || last.bindingProofDigest !== current.bindingProofDigest || last.fencedAt !== current.fencedAt) throw new Error("cancelled-save-last-attempt-mismatch");
  return attempts.slice(0, after.generation);
}

function verifyChain(current: Exclude<WriteIntentRecord, { status: "observed-present" }>, after: Settled,
  attempts: ReturnType<AuthorityRepositories["writeAttempts"]["listByIntent"]>) {
  if (saveDigest(current.occurrence ?? null) !== saveDigest(after.occurrence ?? null) || attempts.length !== current.generation
    || attempts.some((attempt, index) => attempt.generation !== index + 1 || attempt.writeIntentId !== after.writeIntentId
      || attempt.bindingProof.taskId !== after.taskId || attempt.bindingProof.leaseId !== attempt.leaseId
      || attempt.bindingProof.runId !== attempt.runId || attempt.bindingProof.attempt !== attempt.runAttempt
      || attempt.generation < current.generation && !["parked", "safe-to-retry"].includes(attempt.outcome.state))) {
    throw new Error("cancelled-save-attempt-chain-mismatch");
  }
}

function verifyProof(repositories: AuthorityRepositories, settlement: Settlement, after: Settled) {
  if (after.status === "retryable") {
    if (after.settlement.state !== "operator-confirmed-absent" || after.settlement.evidence === undefined
      || saveDigest(after.settlement.evidence) !== settlement.proofDigest
      || settlement.checkpoint !== undefined || settlement.checkpointDigest !== undefined) throw new Error("cancelled-save-absence-mismatch");
    return;
  }
  const publication = repositories.writeIntents.getPublication(after.writeIntentId);
  if (publication === undefined || settlement.checkpoint === undefined || saveDigest(after.completionProof) !== settlement.proofDigest
    || settlement.checkpointDigest !== saveDigest(publication.checkpoint)
    || saveDigest(timelineCheckpointReference(publication.checkpoint)) !== saveDigest(settlement.checkpoint)) throw new Error("cancelled-save-checkpoint-mismatch");
  return publication.checkpoint;
}

function verifyActivity(repositories: AuthorityRepositories, run: RunRecord,
  end: End & { cancelledSave: NonNullable<End["cancelledSave"]>; settlement: Settlement }, auditFor: CancelledAnswerAudit) {
  const { settlement, cancelledSave: claim } = end;
  const activity = RecoveryActivitySchema.strip().parse(end);
  const opened = repositories.timelineEvents.get(answerActivityId(claim.commandId));
  const audit = auditFor(repositories, claim.commandId);
  const { digest, ...evidence } = settlement;
  const { after } = evidence;
  if (audit?.cancelledSave === undefined || claim.auditDigest !== saveDigest(audit) || claim.auditId !== audit.auditId
    || claim.commandId !== audit.request.commandId || opened?.payload.kind !== "recovery-activity-started"
    || saveDigest(opened.payload) !== saveDigest({ ...activity, kind: "recovery-activity-started" })
    || digest !== saveDigest({ activity, evidence }) || (after.status !== "committed" && after.status !== "retryable")
    || after.resolution === undefined || after.runId !== run.envelope.runId || activity.runId !== after.runId
  ) throw new Error("cancelled-save-receipt-mismatch");
  verifyTimesAndOwner(run, activity, after, { completedAt: audit.completedAt, endedAt: end.endedAt });
  return { audit, after, activity, original: audit.cancelledSave };
}

function verifyTimesAndOwner(run: RunRecord, activity: ReturnType<typeof RecoveryActivitySchema.parse>, after: Settled, times: { completedAt: string; endedAt: string }) {
  if (activity.writeAttemptId !== after.currentAttemptId || activity.writeIntentId !== after.writeIntentId || activity.generation !== after.generation
    || activity.traceId !== run.envelope.traceId || activity.attempt !== run.envelope.attempt || activity.workflow !== run.envelope.workflow
    || Date.parse(activity.openedAt) < Date.parse(times.completedAt) || Date.parse(after.updatedAt) < Date.parse(activity.openedAt)
    || Date.parse(after.updatedAt) > Date.parse(times.endedAt)) throw new Error("cancelled-save-receipt-mismatch");
}

export function cancelledSaveHistory(repositories: AuthorityRepositories, run: RunRecord, auditFor: CancelledAnswerAudit | undefined) {
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled") return;
  const end = retainedSettlement(repositories, run);
  if (end === undefined) return;
  if (auditFor === undefined) throw new Error("cancelled-save-audit-reader-missing");
  const { settlement, cancelledSave: claim } = end;
  if (claim === undefined || settlement === undefined) throw new Error("cancelled-save-record-missing");
  const { audit, after, activity, original } = verifyActivity(repositories, run, { ...end, settlement, cancelledSave: claim }, auditFor);
  const answer = authenticateAnswer(repositories, run, original.before, audit);
  authenticateParkedWriteResolution(after, answer.attempt, answer.command, audit);
  const attempts = verifyGeneration(repositories, after);
  if (claim.runVersion !== answer.recheck.expectedRunVersion || answer.recheck.nodeId !== activity.nodeId || after.status === "committed" && !confirmsSavedWrite(answer.command)
    || saveDigest(attempts) !== original.attemptsDigest
    || saveDigest(repositories.evidenceReceipts.findByRun(after.runId) ?? null) !== original.receiptDigest) throw new Error("cancelled-save-original-mismatch");
  return { after, answer, attempts, checkpoint: verifyProof(repositories, settlement, after), eventId: answerEndId(claim.commandId) };
}

export function cancelledReceiptInputs(repositories: AuthorityRepositories, run: RunRecord, auditFor: CancelledAnswerAudit) {
  const history = cancelledSaveHistory(repositories, run, auditFor);
  if (history === undefined) return {};
  const { answer, attempts, checkpoint } = history;
  const { workflow, itemId, runId } = run.envelope;
  const checkpoints = repositories.runCheckpoints.listByItem(workflow, itemId, runId);
  const original = checkpoint === undefined ? checkpoints : checkpoints.filter(row => saveDigest(row) !== saveDigest(checkpoint));
  if (checkpoints.length !== original.length + Number(checkpoint !== undefined)) throw new Error("cancelled-save-checkpoint-count");
  const intents = repositories.writeIntents.listByRun(runId).filter(row => row.writeIntentId !== answer.before.writeIntentId);
  const writes = [...intents, answer.before].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.writeIntentId.localeCompare(b.writeIntentId))
    .map(intent => ({ intent, attempts: intent === answer.before ? attempts : repositories.writeAttempts.listByIntent(intent.writeIntentId) }));
  return { listCheckpointsByRun: () => original, listWritesByRun: () => writes };
}
