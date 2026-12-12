import type { EvidenceSchemaReader } from "../storage/evidence-schema-admission.js";
import { checkpointRecordKey, type RunCheckpointRecord } from "./checkpoint.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { z } from "zod";
import type { AnyCommitTaskContract } from "../task/task-contract.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";
import { TransactionOutcomeSchema } from "../../rules/write-safety/write-safety-primitives.js";
import { DelegationEdgeIdSchema, DelegationManifestIdSchema, FailureIdSchema, ItemIdSchema, NonNegativeIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { DelegationCancellationSchema } from "./delegation-policy.js";
import type { TypedTransactionOutcome } from "./graph.js";

export function projectTransactionOutcome<C extends AnyCommitTaskContract>(
  commit: C,
  storedValue: unknown,
  context: string,
  retained?: Readonly<{ checkpoint: RunCheckpointRecord; schemaReader?: EvidenceSchemaReader }>,
): TypedTransactionOutcome<C> {
  const outcome = TransactionOutcomeSchema.parse(storedValue);
  if (retained !== undefined && canonicalJsonStringify(retained.checkpoint.output.value) !== canonicalJsonStringify(storedValue))
    throw new Error("transaction-projection-source-changed");
  const outputSchemaHash = deriveSchemaHash(commit.output, "output");
  const outputHash = retained?.schemaReader?.({ kind: "checkpoint-output", id: checkpointRecordKey(retained.checkpoint) },
    retained.checkpoint, outcome.output.schemaHash, outputSchemaHash) ?? outcome.output.schemaHash;
  if (outputHash !== outputSchemaHash) {
    throw new Error(
      `${context}: stored transaction outcome binds commit output schema ${outcome.output.schemaHash}, `
      + `and ${commit.id} now declares ${outputSchemaHash}`,
    );
  }
  const proofSchema = commit.writeSafety.completion.proofSchema;
  const proofSchemaHash = deriveSchemaHash(proofSchema, "output");
  const proofHash = retained?.schemaReader?.({ kind: "checkpoint-proof", id: checkpointRecordKey(retained.checkpoint) },
    retained.checkpoint, outcome.proof.schemaHash, proofSchemaHash) ?? outcome.proof.schemaHash;
  if (proofHash !== proofSchemaHash) {
    throw new Error(
      `${context}: stored transaction outcome binds completion proof schema ${outcome.proof.schemaHash}, `
      + `and ${commit.id} now declares ${proofSchemaHash}`,
    );
  }
  const projected = Object.freeze({
    disposition: outcome.disposition,
    proofSource: outcome.proofSource,
    output: commit.output.parse(outcome.output.value),
    proof: proofSchema.parse(outcome.proof.value),
  });
  const ExactProjection = z.custom<TypedTransactionOutcome<C>>(
    (candidate) => candidate === projected,
    "transaction outcome projection was not assembled by projectTransactionOutcome",
  );
  return ExactProjection.parse(projected);
}

export function childRunOutcomeSchema<ResultSchema extends z.ZodType>(result: ResultSchema) {
  const identity = { runId: RunIdSchema, itemId: ItemIdSchema } as const;
  return z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("done"), ...identity, output: result }),
    z.strictObject({ state: z.literal("failed"), ...identity, failureId: FailureIdSchema }),
    z.strictObject({
      state: z.literal("cancelled"),
      ...identity,
      ...DelegationCancellationSchema.shape,
    }),
    z.strictObject({
      state: z.literal("blocked"),
      ...identity,
      failureId: FailureIdSchema,
      reason: z.string().min(1),
    }),
  ]);
}

export const DelegationManifestRefSchema = z.strictObject({
  manifestId: DelegationManifestIdSchema,
  edgeId: DelegationEdgeIdSchema,
  childCount: NonNegativeIntSchema,
});
export type DelegationManifestRef = z.infer<typeof DelegationManifestRefSchema>;
