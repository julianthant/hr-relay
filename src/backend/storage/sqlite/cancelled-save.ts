import type { RunRecord } from "../../../models/run/record.js";
import type { CommandAuditRecord } from "../../../rules/commands/commands.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { WORKER_REQUEST_DEADLINE_MS } from "../../../models/run/worker-control.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { authenticateParkedWriteRecheck, isCurrentWriteAttempt } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Readers = Pick<AuthorityRepositories, "writeIntents" | "writeAttempts" | "commands" | "commandAudits" | "timelineEvents">;
export const saveDigest = (value: unknown) => sha256Hex(canonicalJsonStringify(value));
export const answerActivityId = (id: string) => deriveStableUuid("cancelled-save-read", id);
export const answerEndId = (id: string) => deriveStableUuid("recovery-activity-ended", answerActivityId(id));

export function cancelledSave(repositories: Pick<Readers, "writeIntents" | "writeAttempts">, run: RunRecord) {
  const { envelope, lifecycle } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "cancelled" || envelope.dryRun) return;
  return waitingSave(repositories, run);
}

export function canCancelWaitingSave(repositories: Pick<Readers, "writeIntents" | "writeAttempts">, run: RunRecord) {
  if (run.lifecycle.state !== "parked-write" || run.envelope.dryRun) return false;
  const saved = waitingSave(repositories, run);
  return saved?.intent.writeIntentId === run.lifecycle.writeIntentId && saved.intent.generation === run.lifecycle.intentGeneration;
}

function waitingSave(repositories: Pick<Readers, "writeIntents" | "writeAttempts">, { envelope }: RunRecord) {
  const parked = repositories.writeIntents.listByRun(envelope.runId).filter(intent => intent.status === "parked" || intent.status === "attempting");
  const [intent] = parked;
  if (intent?.status !== "parked" || intent.recheck !== undefined) return;
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  if (parked.length !== 1 || intent.workflowId !== envelope.workflow || intent.itemId !== envelope.itemId
    || intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt || attempt?.outcome.state !== "parked"
    || intent.bindingProof.taskId !== intent.taskId || intent.bindingProof.runId !== intent.runId || intent.bindingProof.attempt !== intent.runAttempt
    || intent.bindingProof.leaseId !== attempt.leaseId || !isCurrentWriteAttempt(intent, attempt)) throw new Error("cancelled-save-owner-mismatch");
  return { intent, attempt };
}

export function liveAnswer(repositories: Readers, run: RunRecord, before: WriteIntentRecord, now: string) {
  const pending = repositories.commands.listRunWriteAnswers(run.envelope.runId).flatMap(command => {
    const audit = repositories.commandAudits.findByCommand(command.commandId);
    if (audit?.cancelledSave === undefined || audit.cancelledSave.before.writeIntentId !== before.writeIntentId
      || repositories.timelineEvents.get(answerEndId(command.commandId)) !== undefined
      || Date.parse(now) - Date.parse(audit.completedAt) >= WORKER_REQUEST_DEADLINE_MS) return [];
    return [authenticateAnswer(repositories, run, before, audit)];
  });
  if (pending.length > 1) throw new Error("cancelled-save-duplicate-claim");
  return pending[0];
}

export function authenticateAnswer(repositories: Readers, run: RunRecord, before: WriteIntentRecord, audit: CommandAuditRecord) {
  if (before.status !== "parked" || audit.cancelledSave?.runDigest !== saveDigest(run)
    || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled" || run.envelope.dryRun
    || audit.cancelledSave === undefined || saveDigest(audit.cancelledSave.before) !== saveDigest(before)
    || before.runId !== run.envelope.runId || before.runAttempt !== run.envelope.attempt) throw new Error("cancelled-save-target-changed");
  const attempt = repositories.writeAttempts.get(before.currentAttemptId);
  const checked = authenticateParkedWriteRecheck(audit.writeResolution, attempt, repositories.commands.get(audit.request.commandId), audit);
  const { intent, command } = checked;
  if (intent.recheck === undefined || command.type === "fail-read-back" || command.target.expectedVersion !== run.version
    || intent.bindingProof.afterPrepareSpanPath !== run.envelope.traceId + "/" + intent.recheck.nodeId + "/prepare"
    || command.source.startsWith("assistant")) throw new Error("cancelled-save-claim-mismatch");
  return { ...checked, command, run, before, recheck: intent.recheck };
}
