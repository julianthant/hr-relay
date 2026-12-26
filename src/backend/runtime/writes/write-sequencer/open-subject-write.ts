import { z } from "zod";
import { EarlierWriteEvidenceSchema, type EarlierWriteEvidence } from "../../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "../../../../rules/write-safety/subject-binding.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { savedRecordSystem } from "../../../runs/decisions/decision-catalog.js";
import type { TransactionRuntimeNode } from "../write-resolution-binding.js";
import type { WriteSequencerRepositories } from "../write-sequencer.js";

export type SubjectWrite = Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown; system: string; key: string }>;
type OpenWriteRepositories = Readonly<{ writeIntents: Pick<WriteSequencerRepositories["writeIntents"], "listBySystem"> }>
  & Pick<WriteSequencerRepositories, "writeAttempts" | "runCheckpoints">;

function savedEffect(write: WriteIntentRecord): EarlierWriteEvidence["saved"] {
  if (write.status === "committed") return { proof: write.completionProof.value };
  return write.status === "observed-present" ? { proof: write.observedProof.value } : undefined;
}

function subjectNameMatches({ writeAttempts }: OpenWriteRepositories, { commitContract, commitInput }: SubjectWrite,
  earlier: WriteIntentRecord): boolean | undefined {
  const proof = "currentAttemptId" in earlier ? writeAttempts.get(earlier.currentAttemptId)?.bindingProof : undefined;
  const { subject } = commitContract;
  if (proof?.kind !== "subject-match" || subject.kind !== "person") return undefined;
  const name = readInputPath(commitInput, subject.expected.fromInput, commitContract.id);
  return proof.expected.bindingDigest === subjectBindingDigest(subject.expected.identity,
    normalizeSubjectIdentifier(subject.expected.identity, name, commitContract.id));
}

export function refuseOpenSubjectWrite(repositories: OpenWriteRepositories, write: SubjectWrite): void {
  const { commitContract, commitInput, system, key } = write;
  const policy = commitContract.writeSafety.idempotency.oneOpenWrite;
  if (policy === undefined) return;
  const recorded = repositories.writeIntents.listBySystem(system, "recorded").filter(other => other.taskId === commitContract.id);
  if (recorded.some(own => own.idempotencyKey === key && savedEffect(own) !== undefined)) return;
  for (const other of recorded) {
    if (other.idempotencyKey === key) continue;
    let storedInputs: unknown[];
    let nameMatches: boolean | undefined;
    try {
      storedInputs = !("runId" in other) ? []
        : repositories.runCheckpoints.listByRunNodeAttempt({ workflowId: other.workflowId, itemId: other.itemId,
          runId: other.runId, nodeId: policy.sourceNode, attempt: other.runAttempt }).map(row => row.output.value);
      nameMatches = subjectNameMatches(repositories, write, other);
    } catch {
      throw new TaskError(commitContract.id, "EARLIER_HIRE_UNREADABLE", "Relay could not read an earlier hire record. Nothing was submitted.",
        { earlierWriteIntentId: other.writeIntentId });
    }
    const evidence = EarlierWriteEvidenceSchema.parse({ idempotencyKey: other.idempotencyKey, storedInputs,
      subjectNameMatches: nameMatches, saved: savedEffect(other) });
    if (z.boolean().parse(Reflect.apply(policy.blocks, undefined, [commitInput, evidence]))) throw earlierWriteError(commitContract, other);
  }
}

function earlierWriteError(commitContract: AnyCommitTaskContract, earlier: WriteIntentRecord) {
  const [code, message] = savedEffect(earlier) === undefined
    ? ["EARLIER_SAVE_UNRESOLVED", "An earlier save for this person is not settled, so Relay will not submit another one."] as const
    : ["EARLIER_SAVE_NOT_REVIEWED", "An earlier hire may match. It was missing from the review."] as const;
  return new TaskError(commitContract.id, code, message, { earlierWriteIntentId: earlier.writeIntentId });
}

export function refuseStoredAbsence({ node, commitContract }: Readonly<{ node: TransactionRuntimeNode; commitContract: AnyCommitTaskContract }>,
  durable: WriteIntentRecord | undefined): void {
  if (durable?.status !== "retryable") return;
  const policy = commitContract.writeSafety.idempotency.recoveryAbsence;
  if (policy.kind === "unprovable") throw new Error(policy.reason);
  if (node.onAbsence !== "stay-parked") return;
  const system = savedRecordSystem(commitContract.id);
  throw new Error(`An earlier save of this record in ${system} had an unclear result, so Relay will not submit it again. Check ${system}.`);
}
