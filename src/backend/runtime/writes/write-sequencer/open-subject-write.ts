import { z } from "zod";
import { EarlierWriteEvidenceSchema } from "../../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { savedRecordSystem } from "../../../runs/decisions/decision-catalog.js";
import type { TransactionRuntimeNode } from "../write-resolution-binding.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "./write-staging.js";
import type { WriteSequencerRepositories } from "./write-sequencer-ports.js";

export type SubjectWrite = Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown; system: string; key: string; since?: string }>;
type OpenWriteRepositories = Readonly<{ writeIntents: Pick<WriteSequencerRepositories["writeIntents"], "listBySystem"> }>
  & Pick<WriteSequencerRepositories, "writeAttempts" | "runCheckpoints">;
type AttemptedWrite = Extract<WriteIntentRecord, { status: "attempting" | "parked" | "retryable" | "committed" }>;

function blocksAnotherWrite({ commitContract, since }: SubjectWrite, other: WriteIntentRecord): other is AttemptedWrite {
  if (other.taskId !== commitContract.id || other.status === "observed-present") return false;
  return other.status !== "committed" || since !== undefined && Date.parse(other.fencedAt) >= Date.parse(since);
}

function subjectNameMatches({ writeAttempts }: OpenWriteRepositories, { commitContract, commitInput }: SubjectWrite,
  currentAttemptId: string): boolean | undefined {
  const proof = writeAttempts.get(currentAttemptId)?.bindingProof;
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
  const earlier = repositories.writeIntents.listBySystem(system, "recorded").filter(other => blocksAnotherWrite(write, other)).find(other => {
    if (other.idempotencyKey === key) return false;
    const storedInputs = repositories.runCheckpoints.listByRunAttempt(other.workflowId, other.itemId, other.runId, other.runAttempt)
      .filter(row => row.nodeId === policy.sourceNode).map(row => row.output.value);
    return z.boolean().parse(Reflect.apply(policy.mayBeSameSubject, undefined, [commitInput,
      EarlierWriteEvidenceSchema.parse({ idempotencyKey: other.idempotencyKey, storedInputs,
        subjectNameMatches: subjectNameMatches(repositories, write, other.currentAttemptId) })]));
  });
  if (earlier !== undefined) {
    throw new TaskError(commitContract.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save for this person is not settled, so Relay will not submit another one.",
      { earlierWriteIntentId: earlier.writeIntentId });
  }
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
