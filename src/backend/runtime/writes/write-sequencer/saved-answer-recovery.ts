import { z } from "zod";
import type { AnyCommitTaskContract } from "../../../../models/task/task-contract.js";
import { contactEffectIdentity, UcpathContactEffectProofSchema, UcpathContactSetSchema } from "../../../../models/systems/ucpath/emergency-contacts.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../../rules/validation/canonical-json.js";
import { acceptsRecheckTransactionId } from "../../../../rules/write-safety/parked-resolution.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteSequencerRepositories } from "./write-sequencer-ports.js";

type ParkedIntent = Extract<WriteIntentRecord, { status: "parked" }>;
export type SavedAnswerProof = Readonly<{ commitContract: AnyCommitTaskContract; intent: ParkedIntent; proof: JsonValue }>;

export class SavedAnswerRefusedError extends Error {
  constructor(detail: string) {
    super(`Relay found a matching record, but ${detail}. The write stays parked.`);
    this.name = "SavedAnswerRefusedError";
  }
}

export function settlesOnSavedAnswer(commitContract: AnyCommitTaskContract, intent: WriteIntentRecord): intent is ParkedIntent {
  return commitContract.writeSafety.attemptAttribution === undefined && intent.status === "parked"
    && intent.recheck !== undefined && intent.recheck.transactionId === undefined
    && !acceptsRecheckTransactionId(commitContract.writeSafety.completion);
}

const RECORD_ID_FIELDS = ["transactionId", "documentId", "i9Id", "profileId"] as const;
const RecordFieldsSchema = z.record(z.string(), z.unknown());
type RecordId = Readonly<{ field: string; value: string }>;

function recordId(proof: unknown): RecordId | undefined {
  const fields = RecordFieldsSchema.safeParse(proof);
  if (!fields.success) return undefined;
  for (const field of RECORD_ID_FIELDS) {
    const value = fields.data[field];
    if (typeof value === "string" && value !== "") return { field, value };
  }
  return undefined;
}

function namesRecord(candidate: unknown, { field, value }: RecordId): boolean {
  const fields = RecordFieldsSchema.safeParse(candidate);
  return fields.success && fields.data[field] === value;
}

function effectId(commitContract: AnyCommitTaskContract, proof: unknown): string {
  const contact = UcpathContactEffectProofSchema.safeParse(proof);
  if (contact.success) return canonicalJsonStringify({ emplId: contact.data.emplId, effect: contactEffectIdentity(contact.data.effect) });
  const { completion } = commitContract.writeSafety;
  const parsed = completion.proofSchema.safeParse(proof);
  const effect: unknown = !parsed.success || completion.effectIdentity === undefined ? proof
    : Reflect.apply(completion.effectIdentity, undefined, [parsed.data]);
  return canonicalJsonStringify(JsonValueSchema.parse(effect));
}

function settledProof(intent: WriteIntentRecord): unknown {
  return intent.status === "committed" ? intent.completionProof.value
    : intent.status === "observed-present" ? intent.observedProof.value : undefined;
}

function heldByAnotherWrite({ commitContract, intent, proof }: SavedAnswerProof, other: WriteIntentRecord): boolean {
  const settled = settledProof(other);
  if (settled === undefined || other.writeIntentId === intent.writeIntentId) return false;
  const id = recordId(proof);
  return id !== undefined ? namesRecord(settled, id)
    : other.taskId === intent.taskId && effectId(commitContract, settled) === effectId(commitContract, proof);
}

function hasNested(value: JsonValue, matches: (candidate: JsonValue) => boolean): boolean {
  return matches(value) || value !== null && typeof value === "object"
    && Object.values(value).some((nested: JsonValue) => hasNested(nested, matches));
}

function describesRecord({ commitContract, proof }: SavedAnswerProof): (candidate: JsonValue) => boolean {
  const id = recordId(proof);
  if (id !== undefined) return candidate => namesRecord(candidate, id);
  const contact = UcpathContactEffectProofSchema.safeParse(proof);
  if (!contact.success) {
    return candidate => commitContract.writeSafety.completion.proofSchema.safeParse(candidate).success
      && effectId(commitContract, candidate) === effectId(commitContract, proof);
  }
  const effect = contactEffectIdentity(contact.data.effect);
  return candidate => {
    const read = UcpathContactSetSchema.safeParse(candidate);
    return read.success && read.data.observation === "persisted" && read.data.emplId === contact.data.emplId
      && read.data.rows.some(row => row.kind === "contact" && contactEffectIdentity(row.effect) === effect);
  };
}

export function requireUnclaimedRecord(
  repositories: Pick<WriteSequencerRepositories, "runCheckpoints" | "writeIntents">, saved: SavedAnswerProof,
): void {
  const { intent } = saved;
  if (repositories.writeIntents.listSettledBySystem(intent.system).some(other => heldByAnotherWrite(saved, other))) {
    throw new SavedAnswerRefusedError("it already belongs to another saved write");
  }
  const matches = describesRecord(saved);
  const existed = repositories.runCheckpoints.listByItem(intent.workflowId, intent.itemId).some(checkpoint =>
    Date.parse(checkpoint.writtenAt) <= Date.parse(intent.fencedAt) && hasNested(checkpoint.output.value, matches));
  if (existed) throw new SavedAnswerRefusedError("it existed before this write was sent");
}
