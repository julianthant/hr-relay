import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "./write-staging.js";
import type { WriteSequencerRepositories } from "./write-sequencer-ports.js";

export type SubjectWrite = Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown; system: string; key: string; since?: string }>;
type OpenWriteRepositories = Pick<WriteSequencerRepositories, "writeIntents" | "writeAttempts" | "runCheckpoints">;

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
  const earlier = repositories.writeIntents.listOpenByTask(system, commitContract.id, write.since).find(other => {
    if (other.idempotencyKey === key) return false;
    const storedInputs = repositories.runCheckpoints.listByRunAttempt(other.workflowId, other.itemId, other.runId, other.runAttempt)
      .filter(row => row.nodeId === policy.sourceNode).map(row => row.output.value);
    return z.boolean().parse(Reflect.apply(policy.mayBeSameSubject, undefined, [commitInput,
      { idempotencyKey: other.idempotencyKey, storedInputs, subjectNameMatches: subjectNameMatches(repositories, write, other.currentAttemptId) }]));
  });
  if (earlier !== undefined) {
    throw new TaskError(commitContract.id, "EARLIER_SAVE_UNRESOLVED", "An earlier save for this person is not settled, so Relay will not submit another one.",
      { earlierWriteIntentId: earlier.writeIntentId });
  }
}
