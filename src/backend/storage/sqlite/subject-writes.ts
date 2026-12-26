import { z } from "zod";
import { EarlierWriteEvidenceSchema, type EarlierWriteEvidence } from "../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import { RunIdSchema, WriteIntentIdSchema } from "../../../rules/identity/ids.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "../../../rules/write-safety/subject-binding.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

export class UnreadableWrite extends Error {
  readonly intentId;
  readonly runId;

  constructor(row: unknown) {
    super("Recorded save could not be read.");
    this.intentId = z.object({ id: WriteIntentIdSchema }).safeParse(row).data?.id;
    this.runId = z.object({ run_id: RunIdSchema }).safeParse(row).data?.run_id;
  }
}

export function readListedWrite(row: unknown, protectRead: boolean, read: () => WriteIntentRecord) {
  try {
    return read();
  } catch (error) {
    if (!protectRead) throw error;
    throw new UnreadableWrite(row);
  }
}

export type SubjectWrite = Readonly<{ commitContract: AnyCommitTaskContract; commitInput: unknown; system: string; key: string; owner?: Readonly<{ runId: string; attempt: number }> }>;
export type OpenWriteRepositories = Readonly<{ writeIntents: Pick<AuthorityRepositories["writeIntents"], "listBySystem"> }>
  & Pick<AuthorityRepositories, "writeAttempts" | "runCheckpoints">;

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

export function subjectMatches(repositories: OpenWriteRepositories, write: SubjectWrite, other: WriteIntentRecord): boolean {
  const { commitContract, commitInput, key } = write;
  const policy = commitContract.writeSafety.idempotency.oneOpenWrite;
  if (policy === undefined) return false;
  if (other.idempotencyKey === key) return true;
  const storedInputs = !("runId" in other) ? []
    : repositories.runCheckpoints.listByRunNodeAttempt({ workflowId: other.workflowId, itemId: other.itemId,
      runId: other.runId, nodeId: policy.sourceNode, attempt: other.runAttempt }).map(row => row.output.value);
  const evidence = EarlierWriteEvidenceSchema.parse({ idempotencyKey: other.idempotencyKey, storedInputs,
    subjectNameMatches: subjectNameMatches(repositories, write, other), saved: savedEffect(other) });
  return z.boolean().parse(Reflect.apply(policy.blocks, undefined, [commitInput, evidence]));
}
