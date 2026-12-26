import { UcpathTransactionReceiptSchema } from "../../../models/ui/ucpath-ss-smart-hr.js";
import { type RunRecord, RunRecordSchema } from "../../../models/run/record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { type WriteIntentRecord, WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { cancelledRunDigest, cancelledSave, pendingCancelledAnswer, saveDigest } from "../../storage/sqlite/cancelled-save.js";
import { runTarget } from "../lifecycle/run-fan-out.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies, cancelledAnswerAudit } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { requireRun, requireStoredRunWorkflow, type RunCommand } from "./run-command-context.js";
import { z } from "zod";

type WriteResolutionCommand = Extract<RunCommand, { type: "recheck-write" | "resolve-write-absent" | "fail-read-back" }>;

export interface WriteResolutionContext {
  readonly command: WriteResolutionCommand;
  readonly run: RunRecord;
  readonly intent: WriteIntentRecord;
  readonly now: string;
  readonly auditId: string;
}

const WriteResolutionOutcomeSchema = z.strictObject({ run: RunRecordSchema, intent: WriteIntentRecordSchema });
interface PreparedWriteResolution {
  readonly outcome: z.infer<typeof WriteResolutionOutcomeSchema>;
  applyAfterAudit(): z.infer<typeof WriteResolutionOutcomeSchema>;
}

export interface WriteResolutionExecutor {
  recheck(repositories: AuthorityRepositories, context: WriteResolutionContext): PreparedWriteResolution;
  resolveAbsent(repositories: AuthorityRepositories, context: WriteResolutionContext): PreparedWriteResolution;
}

function parkedRun(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: WriteResolutionCommand) {
  const current = requireRun(repositories, request, request.target.runId);
  if (current.version !== request.target.expectedVersion) {
    conflict(
      request,
      current.version,
      `run ${request.target.runId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; refresh before resolving the write`,
    );
  }
  requireStoredRunWorkflow(dependencies, request, current);
  if (request.type !== "fail-read-back" && cancelledSave(repositories, current)?.intent.writeIntentId === request.target.writeIntentId) return current;
  if (current.lifecycle.state !== "parked-write") {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is ${current.lifecycle.state}; only a parked-write run has a write to resolve`,
    );
  }
  if (current.lifecycle.writeIntentId !== request.target.writeIntentId
    || current.lifecycle.intentGeneration !== request.target.intentGeneration) {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is parked on intent ${current.lifecycle.writeIntentId} `
      + `generation ${String(current.lifecycle.intentGeneration)}, not `
      + `${request.target.writeIntentId} generation ${String(request.target.intentGeneration)}; `
      + "the resolution is stale",
    );
  }
  return current;
}

export function validateRecheckNumber(repositories: AuthorityRepositories, request: Extract<RunCommand, { type: "recheck-write" }>) {
  const { transactionId } = request.payload;
  if (transactionId === undefined || UcpathTransactionReceiptSchema.safeParse(transactionId).success) return;
  if (repositories.commands.get(request.commandId) === undefined && repositories.writeIntents.get(request.target.writeIntentId)?.taskId === "ucpath/create-termination") {
    reject(request, "invalid-value", "Enter the transaction number to confirm this save");
  }
}

function parkedIntent(repositories: AuthorityRepositories, request: WriteResolutionCommand) {
  const intent = repositories.writeIntents.get(request.target.writeIntentId);
  if (intent === undefined) {
    throw new Error(
      `run ${request.target.runId} is parked on write intent ${request.target.writeIntentId}, `
      + "which does not exist in authority; refusing to resolve against an inconsistent store",
    );
  }
  if (intent.status !== "parked") {
    reject(
      request,
      "invalid-state",
      `write intent ${request.target.writeIntentId} is ${intent.status}; a ${intent.status} intent has no operator resolution`,
    );
  }
  if (intent.runId !== request.target.runId) {
    throw new Error(
      `run ${request.target.runId} is parked on write intent ${request.target.writeIntentId}, `
      + `but that intent belongs to run ${intent.runId}; refusing to resolve against an inconsistent store`,
    );
  }
  if (intent.generation !== request.target.intentGeneration) {
    reject(
      request,
      "invalid-state",
      `write intent ${request.target.writeIntentId} is at generation ${String(intent.generation)}, not `
      + `${String(request.target.intentGeneration)}; the resolution is stale`,
    );
  }

  if (intent.currentAttemptId !== request.target.writeAttemptId || intent.bindingProofDigest !== request.target.bindingProofDigest
    || intent.idempotencyKeyDigest !== request.payload.occurrenceKeyDigest) reject(request,"invalid-state","Resolution must bind the exact original parked attempt and permanent occurrence key");
  return intent;
}

function applyCancelledAnswer(input: {
  repositories: AuthorityRepositories;
  request: WriteResolutionCommand;
  current: RunRecord;
  intent: WriteIntentRecord;
  planned: WriteIntentRecord;
  now: string;
  issueReceipt: ((runId: string) => unknown) | undefined;
  auditFor: typeof cancelledAnswerAudit;
}): CommandApplication {
  const { repositories, request, current, intent, planned, now, issueReceipt, auditFor } = input;
  const saved = cancelledSave(repositories, current);
  if (saved === undefined || planned.status !== "parked" || planned.recheck === undefined || request.source.startsWith("assistant")
    || pendingCancelledAnswer({ repositories, auditFor }, current, intent, now) !== undefined) {
    reject(request, "invalid-state", "This save is not waiting for another answer.");
  }
  issueReceipt?.(request.target.runId);
  const receipt = repositories.evidenceReceipts.findByRun(request.target.runId);
  if (receipt === undefined) reject(request, "invalid-state", "The original receipt is unavailable.");
  return {
    ...applied(request, [runTarget(request.target.runId)], []),
    cancelledSave: { before: saved.intent, attemptDigest: saveDigest(saved.attempt), runDigest: cancelledRunDigest(current),
      attemptsDigest: saveDigest(repositories.writeAttempts.listByIntent(saved.intent.writeIntentId)), receiptDigest: saveDigest(receipt) },
    writeResolution: WriteIntentRecordSchema.parse({ ...intent, updatedAt: now, recheck: planned.recheck }),
  };
}

export function executeWriteResolution(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: WriteResolutionCommand,
  { now, auditId, receipt: issueReceipt, auditFor }: Pick<WriteResolutionContext, "now" | "auditId"> & {
    receipt: ((runId: string) => unknown) | undefined; auditFor: typeof cancelledAnswerAudit;
  },
): CommandApplication {
  const current = parkedRun(dependencies, repositories, request);
  const intent = parkedIntent(repositories, request);
  const context: WriteResolutionContext = Object.freeze({ command: request, run: current, intent, now, auditId });
  const raw = request.type === "resolve-write-absent"
    ? dependencies.writeResolution.resolveAbsent(repositories, context)
    : dependencies.writeResolution.recheck(repositories, context);
  if (current.lifecycle.state === "terminal") {
    return applyCancelledAnswer({ repositories, request, current, intent, planned: raw.outcome.intent, now, issueReceipt, auditFor });
  }
  const outcome = WriteResolutionOutcomeSchema.parse(raw.outcome);
  if (outcome.run.envelope.runId !== request.target.runId) {
    throw new Error(
      `write resolution for run ${request.target.runId} returned run ${outcome.run.envelope.runId}; `
      + "the executor resolved a different target",
    );
  }
  if (outcome.run.version !== current.version + 1) throw new Error("parked-write-resolution-planned-version-mismatch");
  const application = applied(request, [runTarget(request.target.runId)], [{
    target: runTarget(request.target.runId),
    before: current.version,
    after: outcome.run.version,
  }]);
  return {...application,writeResolution:outcome.intent,afterAudit:()=>{
    const actual = WriteResolutionOutcomeSchema.parse(raw.applyAfterAudit());
    if (canonicalJsonStringify(actual) !== canonicalJsonStringify(outcome)
      || canonicalJsonStringify(repositories.runs.get(request.target.runId)) !== canonicalJsonStringify(outcome.run)
      || canonicalJsonStringify(repositories.writeIntents.get(request.target.writeIntentId)) !== canonicalJsonStringify(outcome.intent)) throw new Error("parked-write-resolution-acknowledged-effects-mismatch");
  }};
}
