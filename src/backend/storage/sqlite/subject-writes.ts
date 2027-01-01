import { ContactPlanOutputSchema } from "../../../models/workflows/emergency-contact-member/contact-plan.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { emergencyContactIdempotencyKey } from "../../../models/systems/ucpath/contact-contract.js";
import { z } from "zod";
import { EarlierWriteEvidenceSchema, type EarlierWriteEvidence } from "../../../models/task/competing-write.js";
import type { AnyCommitTaskContract } from "../../../models/task/task-contract.js";
import { RunIdSchema, WriteIntentIdSchema } from "../../../rules/identity/ids.js";
import { normalizeSubjectIdentifier, readInputPath, subjectBindingDigest } from "../../../rules/write-safety/subject-binding.js";
import { deriveIdempotencyKeyDigest, type WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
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

export function earlierContact({ runCheckpoints }: OpenWriteRepositories, other: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>) {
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
