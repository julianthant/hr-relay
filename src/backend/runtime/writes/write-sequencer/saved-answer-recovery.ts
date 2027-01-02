import { manualUpload } from "../../../../rules/write-safety/parked-resolution.js";
import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { SavedRecordIdentitySchema, savedObservationSource } from "../../../../models/task/write-safety.js";
import { deriveSchemaHash, type SchemaBoundCanonicalValue } from "../../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema, probeVerdictSchema, TransactionOutcomeSchema, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteSequencerRepositories } from "../write-sequencer.js";

type SavedAnswerProof = Readonly<{ commitContract: AnyCommitTaskContract; intent: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>; proof: JsonValue }>;

export class SavedAnswerRefusedError extends Error {
  constructor(detail: string) {
    super(`${detail} The write stays parked.`);
    this.name = "SavedAnswerRefusedError";
  }
}

function recordReaders(saved: SavedAnswerProof) {
  const { commitContract, intent } = saved;
  const { completion, savedRecovery } = commitContract.writeSafety;
  const identify = savedRecovery?.identify ?? manualUpload(completion)?.identify;
  if (identify === undefined) throw new Error("saved-record-identity-undeclared");
  const proofHash = deriveSchemaHash(completion.proofSchema, "output");
  const identity = (proof: unknown) => {
    const result = SavedRecordIdentitySchema.parse(Reflect.apply(identify, undefined, [completion.proofSchema.parse(proof)]));
    if (result[0] !== intent.system) throw new Error("saved-record-identity-system-mismatch");
    return result;
  };
  const target = canonicalJsonStringify(identity(saved.proof));
  const matches = (candidate: readonly string[]) => canonicalJsonStringify(candidate) === target;
  const matchesProof = (proof: SchemaBoundCanonicalValue) => proof.schemaHash === proofHash && matches(identity(proof.value));
  const sources = [
    ...savedRecovery?.observations ?? [],
    savedObservationSource(commitContract.output, output => [identity(Reflect.apply(completion.proofFromOutput, undefined, [output]))]),
    savedObservationSource(probeVerdictSchema(completion.proofSchema), verdict => verdict.state === "present" ? [identity(verdict.proof)] : []),
  ];
  return { matches, matchesProof, sources };
}

type SavedRepositories = Pick<WriteSequencerRepositories, "runCheckpoints" | "writeIntents">;

function isOtherEmployeeRepeat(writeIntents: SavedRepositories["writeIntents"], other: SavedAnswerProof["intent"], prefix: string): boolean {
  if (other.occurrence === undefined) return false;
  const digest = other.occurrence.businessKeyDigest;
  const original = writeIntents.listByBusinessKey(other.system, digest).find(candidate => candidate.idempotencyKeyDigest === digest
    && candidate.taskId === other.taskId && !("occurrence" in candidate));
  return original !== undefined && !original.idempotencyKey.startsWith(prefix);
}

function requireDistinctUnresolvedWrite({ runCheckpoints, writeIntents }: SavedRepositories, saved: SavedAnswerProof) {
  const { commitContract, intent } = saved;
  const { completion, idempotency, savedRecovery } = commitContract.writeSafety;
  const policy = savedRecovery?.competingWrite;
  if (policy === undefined) return;
  const proof = completion.proofSchema.parse(saved.proof);
  const targetSchemaHash = deriveSchemaHash(commitContract.input, "output");
  const keyPrefix = z.string().min(1).parse(Reflect.apply(policy.businessKeyPrefix, undefined, [proof]));
  for (const other of writeIntents.listBySystem(intent.system, "unresolved")) {
    if (other.status !== "attempting" && other.status !== "parked") throw new Error("competing-intent-not-unresolved");
    if (other.writeIntentId === intent.writeIntentId || other.taskId !== commitContract.id) continue;
    if (other.occurrence === undefined && !other.idempotencyKey.startsWith(keyPrefix)) continue;
    const businessKeyDigest = other.occurrence?.businessKeyDigest ?? other.idempotencyKeyDigest;
    const targets = runCheckpoints.listByRunAttempt(other.workflowId, other.itemId, other.runId, other.runAttempt)
      .filter(row => row.nodeId === policy.sourceNode && row.output.schemaHash === targetSchemaHash
        && Date.parse(row.writtenAt) <= Date.parse(other.fencedAt))
      .map(row => commitContract.input.parse(row.output.value))
      .filter(target => {
        const key = IdempotencyKeySchema.parse(Reflect.apply(idempotency.key, undefined, [target]));
        return deriveIdempotencyKeyDigest(intent.system, key) === businessKeyDigest;
      });
    if (targets.length === 0 && !isOtherEmployeeRepeat(writeIntents, other, keyPrefix)) throw new SavedAnswerRefusedError(policy.missingSource);
    if (targets.some(target => z.boolean().parse(Reflect.apply(policy.matches, undefined, [target, proof])))) {
      throw new SavedAnswerRefusedError(policy.conflict);
    }
  }
}

export function requireUnclaimedRecord(repositories: SavedRepositories, saved: SavedAnswerProof): void {
  const { intent } = saved;
  const { matches, matchesProof, sources } = recordReaders(saved);
  requireDistinctUnresolvedWrite(repositories, saved);
  const owned = repositories.writeIntents.listBySystem(intent.system, "settled").some(other => {
    if (other.writeIntentId === intent.writeIntentId) return false;
    return other.status === "committed" ? matchesProof(other.completionProof)
      : other.status === "observed-present" && matchesProof(other.observedProof);
  });
  if (owned) throw new SavedAnswerRefusedError("Relay found a matching record, but it already belongs to another saved write.");
  const observations = new Map(sources.map(source => [deriveSchemaHash(source.schema, "output"), source.identify]));
  const outcomeHash = deriveSchemaHash(TransactionOutcomeSchema, "output");
  const prior = repositories.runCheckpoints.listObservationsBefore([...observations.keys(), outcomeHash], intent.fencedAt).some(({ output }) => {
    if (output.schemaHash === outcomeHash) {
      const outcome = TransactionOutcomeSchema.parse(output.value);
      return matchesProof(outcome.proof);
    }
    const identify = observations.get(output.schemaHash);
    if (identify === undefined) throw new Error("saved-record-observation-schema-missing");
    return z.array(SavedRecordIdentitySchema).parse(Reflect.apply(identify, undefined, [output.value])).some(matches);
  });
  if (prior) throw new SavedAnswerRefusedError("Relay found a record indistinguishable from one it read before this write was sent.");
}

export function requireNoEarlierAttestation(repositories: Pick<WriteSequencerRepositories, "writeIntents">, saved: SavedAnswerProof): void {
  if (saved.commitContract.writeSafety.savedRecovery === undefined) return;
  const { matchesProof } = recordReaders(saved);
  const owned = repositories.writeIntents.listBySystem(saved.intent.system, "settled").some(other => other.status === "committed"
    && other.writeIntentId !== saved.intent.writeIntentId && matchesProof(other.completionProof)
    && repositories.writeIntents.getPublication(other.writeIntentId)?.ledger.proofSource === "operator-attestation");
  if (owned) throw new Error("The record is already owned by a write the operator confirmed. The write stays parked.");
}
