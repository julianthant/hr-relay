import { localDatePart } from "../../../rules/time/clock.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../models/run/worker-control.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { CommandAuditRecord } from "../../../rules/commands/commands.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { authenticateParkedWriteRecheck, isCurrentWriteAttempt } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteAttemptRecord, WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Readers = Pick<AuthorityRepositories, "writeIntents" | "writeAttempts" | "commands" | "timelineEvents">;
type ParkedSaveIntent = Extract<WriteIntentRecord, { status: "parked" }>;
export const saveDigest = (value: unknown) => FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(value)));

export function cancelledRunDigest({ version: _version, updatedAt: _updatedAt, displayName: _displayName, ...run }: RunRecord) {
  return saveDigest(run);
}
export const answerActivityId = (id: string) => deriveStableUuid("cancelled-save-read", id);
export const answerEndId = (id: string) => deriveStableUuid("recovery-activity-ended", answerActivityId(id));

export function cancelledSave(repositories: Pick<Readers, "writeIntents" | "writeAttempts">, run: RunRecord) {
  const { envelope, lifecycle } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "cancelled" || envelope.dryRun) return;
  return waitingSave(repositories, run);
}

function waitingOwner(intent: ParkedSaveIntent, attempt: WriteAttemptRecord | undefined, envelope: RunRecord["envelope"]) {
  if (attempt === undefined) throw new Error("cancelled-save-owner-mismatch");
  const wrongRun = intent.workflowId !== envelope.workflow || intent.itemId !== envelope.itemId
    || intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt || attempt.outcome.state !== "parked";
  if (wrongRun || intent.bindingProof.taskId !== intent.taskId || intent.bindingProof.runId !== intent.runId
    || intent.bindingProof.attempt !== intent.runAttempt || intent.bindingProof.leaseId !== attempt.leaseId
    || !isCurrentWriteAttempt(intent, attempt)) throw new Error("cancelled-save-owner-mismatch");
  return { intent, attempt };
}

export function waitingSave(repositories: Pick<Readers, "writeIntents" | "writeAttempts">, { envelope }: RunRecord) {
  const parked = repositories.writeIntents.listByRun(envelope.runId).filter(intent => intent.status === "parked" || intent.status === "attempting");
  if (parked.length !== 1) return;
  const intent = parked[0];
  if (intent === undefined || intent.status !== "parked" || intent.recheck !== undefined) return;
  return waitingOwner(intent, repositories.writeAttempts.get(intent.currentAttemptId), envelope);
}

export function authenticateAnswer(repositories: Readers, run: RunRecord, before: WriteIntentRecord, audit: CommandAuditRecord) {
  if (before.status !== "parked" || audit.cancelledSave === undefined || audit.cancelledSave.runDigest !== cancelledRunDigest(run)
    || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled" || run.envelope.dryRun
    || saveDigest(audit.cancelledSave.before) !== saveDigest(before)
    || before.runId !== run.envelope.runId || before.runAttempt !== run.envelope.attempt) throw new Error("cancelled-save-target-changed");
  return checkedAnswer(repositories, run, before, audit);
}

function checkedAnswer(repositories: Readers, run: RunRecord, before: Extract<WriteIntentRecord, { status: "parked" }>, audit: CommandAuditRecord) {
  const attempt = repositories.writeAttempts.get(before.currentAttemptId);
  const checked = authenticateParkedWriteRecheck(audit.writeResolution, attempt, repositories.commands.get(audit.request.commandId), audit);
  const { intent, command } = checked;
  if (intent.recheck === undefined || command.type === "fail-read-back" || command.target.expectedVersion > run.version
    || intent.bindingProof.afterPrepareSpanPath !== run.envelope.traceId + "/" + intent.recheck.nodeId + "/prepare"
    || command.source.startsWith("assistant")) throw new Error("cancelled-save-claim-mismatch");
  return { ...checked, command, run, before, recheck: intent.recheck };
}

function answerReadExpired(repositories: AuthorityRepositories, commandId: string, now: string) {
  const start = repositories.timelineEvents.get(answerActivityId(commandId));
  if (start === undefined) return false;
  if (start.payload.kind !== "recovery-activity-started") return true;
  return Date.parse(now) - Date.parse(start.payload.openedAt) >= WORKER_REQUEST_DEADLINE_MS;
}

export function pendingCancelledAnswer({ repositories, auditFor }: {
  repositories: AuthorityRepositories;
  auditFor: (repositories: AuthorityRepositories, commandId: string) => CommandAuditRecord | undefined;
}, run: RunRecord, before: WriteIntentRecord, now: string) {
  const pending = repositories.commands.listRunWriteAnswers(run.envelope.runId).flatMap(command => {
    const audit = auditFor(repositories, command.commandId);
    if (audit?.cancelledSave === undefined || audit.cancelledSave.before.writeIntentId !== before.writeIntentId
      || repositories.timelineEvents.get(answerEndId(command.commandId)) !== undefined
      || answerReadExpired(repositories, command.commandId, now)) return [];
    return [authenticateAnswer(repositories, run, before, audit)];
  });
  if (pending.length > 1) throw new Error("cancelled-save-duplicate-claim");
  return pending[0];
}

export function closeInterruptedAnswers(repositories: AuthorityRepositories, now: string, workerId?: string) {
  const timeline = repositories.timelineEvents;
  for (const intent of repositories.writeIntents.listUnresolved()) {
    if (intent.status !== "parked") continue;
    for (const command of repositories.commands.listRunWriteAnswers(intent.runId)) {
      const start = timeline.get(answerActivityId(command.commandId));
      if (start?.payload.kind !== "recovery-activity-started") continue;
      const { kind: _kind, ...activity } = start.payload;
      const claim = activity.cancelledSave;
      if (claim === undefined || claim.commandId !== command.commandId || activity.writeIntentId !== intent.writeIntentId
        || workerId !== undefined && claim.workerId !== workerId) continue;
      const eventId = answerEndId(command.commandId);
      if (timeline.get(eventId) !== undefined) continue;
      const result = timeline.append({
        schemaVersion: 1, eventId, workflow: activity.workflow, scope: { kind: "run", runId: activity.runId },
        occurredAt: now, recordedAt: now, retentionDate: localDatePart(new Date(now)), source: { kind: "native" },
        payload: { ...activity, kind: "recovery-activity-ended", endedAt: now },
      });
      if (result.state !== "inserted") throw new Error("cancelled-save-recovery-end-missing");
    }
  }
}
