import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { savedRecordSystem } from "../../../runs/decisions/decision-catalog.js";
import { subjectMatches, UnreadableWrite, type OpenWriteRepositories, type SubjectWrite } from "../../../storage/sqlite/subject-writes.js";
import type { TransactionRuntimeNode } from "../write-resolution-binding.js";

export type { SubjectWrite };

function unreadable(contract: AnyCommitTaskContract, earlierWriteIntentId?: string) {
  return new TaskError(contract.id, "EARLIER_HIRE_UNREADABLE", ERROR_CATALOG.EARLIER_HIRE_UNREADABLE.text, { earlierWriteIntentId });
}

function recordedWrites(repositories: OpenWriteRepositories, { system, commitContract }: SubjectWrite) {
  try {
    return repositories.writeIntents.listBySystem(system, "recorded").filter(other => other.taskId === commitContract.id);
  } catch (error) {
    throw unreadable(commitContract, error instanceof UnreadableWrite ? error.intentId : undefined);
  }
}

function reusableWrite(other: WriteIntentRecord, { key, owner }: SubjectWrite) {
  if (other.idempotencyKey !== key) return false;
  if (other.status === "committed" || other.status === "observed-present") return true;
  return other.status === "attempting" && other.runId === owner?.runId && other.runAttempt === owner.attempt;
}

export function refuseOpenSubjectWrite(repositories: OpenWriteRepositories, write: SubjectWrite): void {
  const { commitContract } = write;
  if (commitContract.writeSafety.idempotency.oneOpenWrite === undefined) return;
  const recorded = recordedWrites(repositories, write);
  let damaged: TaskError | undefined;
  let unclear: WriteIntentRecord | undefined;
  let saved: WriteIntentRecord | undefined;
  for (const other of recorded) {
    if (reusableWrite(other, write)) continue;
    try {
      if (!subjectMatches(repositories, write, other)) continue;
    } catch {
      damaged ??= unreadable(commitContract, other.writeIntentId);
      continue;
    }
    if (other.status === "attempting") throw earlierWriteError(commitContract, other);
    if (other.status === "committed" || other.status === "observed-present") saved ??= other;
    else unclear ??= other;
  }
  if (damaged !== undefined) throw damaged;
  const blocker = unclear ?? saved;
  if (blocker !== undefined) throw earlierWriteError(commitContract, blocker);
}

function earlierWriteError(commitContract: AnyCommitTaskContract, earlier: WriteIntentRecord) {
  const [code, message] = earlier.status !== "committed" && earlier.status !== "observed-present"
    ? ["EARLIER_SAVE_UNRESOLVED", "An earlier save for this person is not settled, so Relay will not submit another one."] as const
    : ["EARLIER_SAVE_NOT_REVIEWED", "An earlier hire may match. It was missing from the review."] as const;
  return new TaskError(commitContract.id, code, message, { earlierWriteIntentId: earlier.writeIntentId });
}

export function refuseStoredAbsence({ node, commitContract }: Readonly<{ node: TransactionRuntimeNode; commitContract: AnyCommitTaskContract }>,
  durable: WriteIntentRecord | undefined): void {
  if (durable?.status !== "retryable") return;
  if (commitContract.writeSafety.idempotency.oneOpenWrite !== undefined) throw earlierWriteError(commitContract, durable);
  const policy = commitContract.writeSafety.idempotency.recoveryAbsence;
  if (policy.kind === "unprovable") throw new Error(policy.reason);
  if (node.onAbsence !== "stay-parked") return;
  const system = savedRecordSystem(commitContract.id);
  throw new Error(`An earlier save of this record in ${system} had an unclear result, so Relay will not submit it again. Check ${system}.`);
}
