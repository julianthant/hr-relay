import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { savedObservationSource } from "../../../../models/task/write-safety.js";
import { deriveSchemaHash, type SchemaBoundCanonicalValue } from "../../../../models/validation/schema-bound-value.js";
import { BrowserSystemIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { probeVerdictSchema, TransactionOutcomeSchema, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteSequencerRepositories } from "./write-sequencer-ports.js";

type SavedAnswerProof = Readonly<{ commitContract: AnyCommitTaskContract; intent: Extract<WriteIntentRecord, { status: "attempting" | "parked" }>; proof: JsonValue }>;

export class SavedAnswerRefusedError extends Error {
  constructor(detail: string) {
    super(`${detail} The write stays parked.`);
    this.name = "SavedAnswerRefusedError";
  }
}

const IdentitySchema = z.tuple([BrowserSystemIdSchema, z.string().min(1), z.string().min(1), z.string().min(1)]);

function recordReaders(saved: SavedAnswerProof) {
  const { commitContract, intent } = saved;
  const { completion, savedRecovery } = commitContract.writeSafety;
  if (savedRecovery === undefined) throw new Error("saved-record-identity-undeclared");
  const proofHash = deriveSchemaHash(completion.proofSchema, "output");
  const identity = (proof: unknown) => {
    const result = IdentitySchema.parse(Reflect.apply(savedRecovery.identify, undefined, [completion.proofSchema.parse(proof)]));
    if (result[0] !== intent.system) throw new Error("saved-record-identity-system-mismatch");
    return result;
  };
  const target = canonicalJsonStringify(identity(saved.proof));
  const matches = (candidate: readonly string[]) => canonicalJsonStringify(candidate) === target;
  const matchesProof = (proof: SchemaBoundCanonicalValue) => proof.schemaHash === proofHash && matches(identity(proof.value));
  const sources = [
    ...savedRecovery.observations ?? [],
    savedObservationSource(commitContract.output, output => [identity(Reflect.apply(completion.proofFromOutput, undefined, [output]))]),
    savedObservationSource(probeVerdictSchema(completion.proofSchema), verdict => verdict.state === "present" ? [identity(verdict.proof)] : []),
  ];
  return { matches, matchesProof, sources };
}

export function requireUnclaimedRecord(
  repositories: Pick<WriteSequencerRepositories, "runCheckpoints" | "writeIntents">, saved: SavedAnswerProof,
): void {
  const { intent } = saved;
  const { matches, matchesProof, sources } = recordReaders(saved);
  const owned = repositories.writeIntents.listSettledBySystem(intent.system).some(other => {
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
    return z.array(IdentitySchema).parse(Reflect.apply(identify, undefined, [output.value])).some(matches);
  });
  if (prior) throw new SavedAnswerRefusedError("Relay found a record indistinguishable from one it read before this write was sent.");
}

export function requireNoEarlierAttestation(repositories: Pick<WriteSequencerRepositories, "writeIntents">, saved: SavedAnswerProof): void {
  if (saved.commitContract.writeSafety.savedRecovery === undefined) return;
  const { matchesProof } = recordReaders(saved);
  const owned = repositories.writeIntents.listSettledBySystem(saved.intent.system).some(other => other.status === "committed"
    && other.writeIntentId !== saved.intent.writeIntentId && matchesProof(other.completionProof)
    && repositories.writeIntents.getPublication(other.writeIntentId)?.ledger.proofSource === "operator-attestation");
  if (owned) throw new Error("The record is already owned by a write the operator confirmed. The write stays parked.");
}
