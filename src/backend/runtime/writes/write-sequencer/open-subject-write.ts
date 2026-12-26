import { emergencyContactIdempotencyKey } from "../../../../models/systems/ucpath/contact-contract.js";
import { UcpathContactRefusedError, UcpathContactWriteTargetSchema } from "../../../../models/systems/ucpath/emergency-contacts.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { ContactPlanOutputSchema } from "../../../../models/workflows/emergency-contact-member/contact-plan.js";
import { normalizedName } from "../../../../rules/ucpath/emergency-contact.js";
import { deriveIdempotencyKeyDigest, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { isUnreadableSave, readEarlierSave, unreadableSave } from "../../execution/run-execution-write.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { savedRecordSystem } from "../../../runs/decisions/decision-catalog.js";
import { subjectMatches, type OpenWriteRepositories, type SubjectWrite } from "../../../storage/sqlite/subject-writes.js";
import type { TransactionRuntimeNode } from "../write-resolution-binding.js";

export type { SubjectWrite };

function reusableWrite(other: WriteIntentRecord, { key, owner }: SubjectWrite) {
  if (other.idempotencyKey !== key) return false;
  if (other.status === "committed" || other.status === "observed-present") return true;
  return other.status === "attempting" && other.runId === owner?.runId && other.runAttempt === owner.attempt;
}

function earlierContact({ runCheckpoints }: OpenWriteRepositories, other: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>) {
  const digest = other.occurrence?.businessKeyDigest ?? other.idempotencyKeyDigest;
  const plans = runCheckpoints.listByRunNodeAttempt({ workflowId: other.workflowId, itemId: other.itemId,
    runId: other.runId, nodeId: "contact-plan", attempt: other.runAttempt });
  for (const { writtenAt, output } of plans) {
    if (Date.parse(writtenAt) > Date.parse(other.fencedAt) || output.schemaHash !== deriveSchemaHash(ContactPlanOutputSchema, "output")) continue;
    const parsed = ContactPlanOutputSchema.safeParse(output.value);
    if (!parsed.success) continue;
    const { target } = parsed.data;
    if (deriveIdempotencyKeyDigest(other.system, emergencyContactIdempotencyKey(target)) === digest) return target;
  }
  return undefined;
}

export function refuseCompetingSave(repositories: OpenWriteRepositories, write: SubjectWrite): void {
  const { commitContract, commitInput, system, key } = write;
  if (commitContract.id !== "ucpath/save-emergency-contact") return refuseOpenSubjectWrite(repositories, write);
  const target = UcpathContactWriteTargetSchema.parse(commitInput);
  const unresolved = readEarlierSave(commitContract.id, () => repositories.writeIntents.listBySystem(system, "unresolved", commitContract.id));
  for (const other of unresolved) {
    if (other.taskId !== commitContract.id || other.idempotencyKey === key) continue;
    if (other.status !== "attempting" && other.status !== "parked") throw new Error("competing-intent-not-unresolved");
    try {
      const earlier = readEarlierSave(commitContract.id, () => earlierContact(repositories, other), other.writeIntentId);
      if (earlier !== undefined && (earlier.emplId !== target.emplId || normalizedName(earlier.contact.name) !== normalizedName(target.contact.name))) continue;
    } catch (error) {
      if (!(error instanceof UcpathContactRefusedError) && !isUnreadableSave(error)) throw error;
    }
    throw earlierWriteError(commitContract, other);
  }
}

export function refuseOpenSubjectWrite(repositories: OpenWriteRepositories, write: SubjectWrite): void {
  const { commitContract } = write;
  if (commitContract.writeSafety.idempotency.oneOpenWrite === undefined) return;
  const recorded = readEarlierSave(commitContract.id, () => repositories.writeIntents.listBySystem(write.system, "recorded"));
  const blocker = matchingBlocker(repositories, write, recorded);
  if (blocker !== undefined) throw earlierWriteError(commitContract, blocker);
}

function matchingBlocker(repositories: OpenWriteRepositories, write: SubjectWrite, recorded: readonly WriteIntentRecord[]) {
  const { commitContract } = write;
  let damaged: TaskError | undefined;
  let unclear: WriteIntentRecord | undefined;
  let saved: WriteIntentRecord | undefined;
  for (const other of recorded) {
    if (other.taskId !== commitContract.id || reusableWrite(other, write)) continue;
    try {
      if (!subjectMatches(repositories, write, other)) continue;
    } catch {
      damaged ??= unreadableSave(commitContract.id, other.writeIntentId);
      continue;
    }
    if (other.status === "attempting") throw earlierWriteError(commitContract, other);
    if (other.status === "committed" || other.status === "observed-present") saved ??= other;
    else unclear ??= other;
  }
  if (damaged !== undefined) throw damaged;
  return unclear ?? saved;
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
