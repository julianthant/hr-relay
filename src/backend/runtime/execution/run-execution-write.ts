import { isStoredRecordIntegrityFailure } from "../../storage/sqlite/authority-errors.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { UnreadableWrite } from "../../storage/sqlite/subject-writes.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import type { DryRunBinding } from "../../../models/workflow/dry-run.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { authenticateStoredParkedWriteRecheck } from "../../storage/sqlite/authority-run-evidence.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { confirmsSavedWrite } from "../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { WriteIntentParkCode } from "../../storage/sqlite/write-commit-contracts.js";

type TransactionRuntimeNode = Extract<RuntimeFlowNode, { kind: "transaction" }>;

export function unreadableSave(taskId: AnyCommitTaskContract["id"], earlierWriteIntentId?: string) {
  const code = taskId === "ucpath/create-hire" ? "EARLIER_HIRE_UNREADABLE" : "EARLIER_SAVE_UNREADABLE";
  return new TaskError(taskId, code, ERROR_CATALOG[code].text, { earlierWriteIntentId });
}

export function isUnreadableSave(error: unknown) {
  return error instanceof TaskError && (error.code === "EARLIER_HIRE_UNREADABLE" || error.code === "EARLIER_SAVE_UNREADABLE");
}

export function readEarlierSave<T>(taskId: AnyCommitTaskContract["id"], read: () => T, intentId?: string): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof UnreadableWrite) throw unreadableSave(taskId, error.intentId ?? intentId);
    if (isStoredRecordIntegrityFailure(error)) throw unreadableSave(taskId, intentId);
    throw error;
  }
}

export function checksRetryableSaves(node: TransactionRuntimeNode) {
  return node.onAbsence === "stay-parked" && node.commit.uses.writeSafety.idempotency.oneOpenWrite === undefined;
}

export function unresolvedEarlierSave(taskId: AnyCommitTaskContract["id"], earlierWriteIntentId: string) {
  return new TaskError(taskId, "EARLIER_SAVE_UNRESOLVED", "An earlier save is still unresolved.", { earlierWriteIntentId });
}

export function requestedParkedWriteRecheck(
  repositories: Pick<AuthorityRepositories, "writeIntents"> & Parameters<typeof authenticateStoredParkedWriteRecheck>[0],
  run: RunRecord,
  node: TransactionRuntimeNode,
) {
  if (run.envelope.dryRun || run.envelope.startAt !== node.id) return undefined;
  const matches = readEarlierSave(node.commit.uses.id, () => repositories.writeIntents.listByRun(run.envelope.runId)).filter(intent => intent.status === "parked"
    && intent.taskId === node.commit.uses.id && intent.runAttempt === run.envelope.attempt && intent.recheck?.nodeId === node.id);
  if (matches.length > 1) throw new RunContinuationRefusedError("parked-write-recheck-intent-ambiguous");
  const [intent] = matches;
  if (intent?.status !== "parked" || intent.recheck === undefined) return undefined;
  const recheck = authenticateStoredParkedWriteRecheck(repositories, intent, intent.recheck);
  return { ...recheck, savedAnswer: confirmsSavedWrite(recheck.command) };
}

export function unresolvedSaveRefusal(
  { taskId, runId }: Readonly<{ taskId: AnyCommitTaskContract["id"]; runId: string }>, saves: readonly WriteIntentRecord[], message: string,
): Error {
  const earlier = saves.find(save => save.status === "attempting" && save.runId !== runId)
    ?? saves.find(save => (save.status === "parked" || save.status === "retryable" && save.taskId === "ucpath/create-hire") && save.runId !== runId);
  return earlier === undefined ? new Error(message)
    : new TaskError(taskId, "EARLIER_SAVE_UNRESOLVED", message, { earlierWriteIntentId: earlier.writeIntentId });
}

export interface WriteSequencerContext {
  readonly descriptor: AnyWorkflowDescriptor;
  readonly node: TransactionRuntimeNode;
  readonly run: RunRecord;
  readonly claim: RunClaimToken;
  readonly scope: RuntimeScope;
  readonly dryRun: boolean;
  readonly captureLog?: Pick<TaskLogger, "warn">;
  readonly previewBinding?: DryRunBinding;
  readonly signal: AbortSignal;
  readonly onDurableCommit?: (proof: Readonly<{ writeIntentId: string; confirmedAt: string; proofDigest: string }>) => void;
  readonly onSavedEffectVerified?: (proof: Readonly<{ proofDigest: string }>) => void;
  readonly onDiagnosticDeliveryFailure?: () => void;
}

export interface WriteSequencer {
  executeTransaction(context: WriteSequencerContext): Promise<unknown>;
  executeDryRun(context: WriteSequencerContext): Promise<unknown>;
}


export class WriteParkedError extends Error {
  readonly writeIntentId: string;
  readonly intentGeneration: number;
  readonly parkCode: WriteIntentParkCode;

  constructor(input: Readonly<{
    writeIntentId: string;
    intentGeneration: number;
    parkCode: WriteIntentParkCode;
    message: string;
    cause?: unknown;
  }>) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = "WriteParkedError";
    this.writeIntentId = input.writeIntentId;
    this.intentGeneration = input.intentGeneration;
    this.parkCode = input.parkCode;
  }
}
