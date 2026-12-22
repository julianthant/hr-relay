import type { RunRecord } from "../../../models/run/record.js";
import type { CommandAuditRecordSchema } from "../../../rules/commands/commands.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { z } from "zod";
import type { AuthorityRepositories } from "./authority-repositories.js";

type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
type Audit = z.infer<typeof CommandAuditRecordSchema>;

function answerTransition(repositories: AuthorityRepositories, run: RunRecord, commandId: string, expectedRunVersion: number) {
  const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
  if (audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.request.operation !== "transition"
    || audit.result.kind !== "run" || audit.result.runId !== run.envelope.runId || audit.result.appliedVersion !== expectedRunVersion + 1
    || audit.result.appliedVersion > run.version) return;
  return { request: audit.request.request, version: audit.result.appliedVersion };
}

function matchesRun(run: RunRecord, intent: Parked): boolean {
  const { runId, workflow, itemId, attempt, startAt, traceId } = run.envelope;
  return !run.envelope.dryRun && intent.runId === runId && intent.workflowId === workflow && intent.itemId === itemId
    && intent.runAttempt === attempt && startAt === intent.recheck?.nodeId && intent.bindingProof.afterPrepareSpanPath === `${traceId}/${startAt}/prepare`;
}

function writeAnswerVersion(repositories: AuthorityRepositories, run: RunRecord, audit: Audit): number | undefined {
  const intent = audit.writeResolution;
  if (intent?.status !== "parked" || intent.recheck === undefined || !matchesRun(run, intent)) return;
  const { runId, startAt } = run.envelope;
  const { commandId: answerId, expectedRunVersion } = intent.recheck;
  const commandId = lifecycleCommandId("write-recheck", answerId);
  const applied = answerTransition(repositories, run, commandId, expectedRunVersion);
  if (applied === undefined) return;
  const request = { commandId, runId, startAt, expectedVersion: expectedRunVersion, lifecycle: { state: "queued" },
    writeResolution: { kind: "recheck", commandId: answerId, writeIntentId: intent.writeIntentId, generation: intent.generation,
      writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest } };
  if (canonicalJsonStringify(applied.request) !== canonicalJsonStringify(request)) return;
  const attempt = repositories.writeAttempts.get(intent.currentAttemptId);
  const answer = repositories.commands.get(answerId);
  if (attempt === undefined || answer === undefined) return;
  authenticateParkedWriteRecheck(intent, attempt, answer, audit);
  return applied.version;
}

export function hasWriteAnswerAfterStop(repositories: AuthorityRepositories, run: RunRecord): boolean {
  if (run.envelope.startAt === undefined || run.cancelRequested === true) return false;
  return repositories.writeIntents.listAppliedAnswers(run.envelope.runId).some(audit => writeAnswerVersion(repositories, run, audit) !== undefined);
}

export function canRestoreQueuedWrite(repositories: AuthorityRepositories, run: RunRecord, intent: Parked): boolean {
  if (run.lifecycle.state !== "queued" || run.cancelRequested !== true || run.claimGeneration === 0 || run.pause !== undefined
    || run.delegationRefresh?.phase === "waiting" || intent.recheck === undefined || run.version !== intent.recheck.expectedRunVersion + 1) return false;
  const audit = repositories.writeIntents.listAppliedAnswers(run.envelope.runId).find(audit => audit.auditId === intent.recheck?.auditId);
  return audit !== undefined && canonicalJsonStringify(audit.writeResolution ?? null) === canonicalJsonStringify(intent)
    && writeAnswerVersion(repositories, run, audit) === run.version;
}
