import { z } from "zod";
import { deepFreeze } from "../validation/immutability.js";
import { JsonValueSchema } from "../validation/canonical-json.js";
import {
  ArtifactIdSchema,
  EvidenceRefSchema,
  FingerprintSchema,
  IsoInstantSchema,
  ObservationIdSchema,
  PageStateIdSchema,
} from "../identity/ids.js";
import { SchemaBoundEvidenceValueSchema } from "../../models/validation/schema-bound-value.js";
import {
  DurableWriteDispositionSchema, AlreadyPresentProofSourceSchema, WriteSubjectIdentifierKindSchema,
  CommittedWriteProofSourceSchema,
} from "../../models/write-safety/write-resolution.js";

export const SubjectEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("person"),
    identifierKind: WriteSubjectIdentifierKindSchema,
    bindingDigest: FingerprintSchema,
    displaySuffix: z.string().regex(/^[A-Za-z0-9*@._-]{2,32}$/),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    artifactId: ArtifactIdSchema,
    bindingDigest: FingerprintSchema,
  }),
  z.strictObject({
    kind: z.literal("catalog"),
    catalogKey: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    bindingDigest: FingerprintSchema,
  }),
]);

export const WRITE_PARK_CODES = deepFreeze(["unknown", "ambiguous", "present-proof-invalid", "binding-invalid", "operator-required"] as const);
export const WriteParkCodeSchema = z.enum(WRITE_PARK_CODES);
export type WriteParkCode = z.infer<typeof WriteParkCodeSchema>;

export const AbsentEvidenceSchema = z.strictObject({
  idempotencyKeyDigest: FingerprintSchema,
  source: ObservationIdSchema,
  sourceState: PageStateIdSchema,
  observedAt: IsoInstantSchema,
  queryDigest: FingerprintSchema,
  evidenceRef: EvidenceRefSchema,
});

export function probeVerdictSchema<ProofSchema extends z.ZodType>(proofSchema: ProofSchema) {
  return z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), proof: proofSchema }),
    z.strictObject({ state: z.literal("absent"), evidence: AbsentEvidenceSchema }),
    z.strictObject({
      state: z.literal("ambiguous"),
      matches: z.number().int().min(2),
      observedAt: IsoInstantSchema,
      queryDigest: FingerprintSchema,
      evidence: z.array(EvidenceRefSchema).min(2),
    }),
    z.strictObject({ state: z.literal("unknown"), reason: z.string().min(1), observedAt: IsoInstantSchema }),
  ]);
}

export const NegativeSettlementPolicySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("stabilized"),
    minSinceFenceMs: z.number().int().positive(),
    consistentReads: z.union([z.literal(2), z.literal(3)]),
    minBetweenReadsMs: z.number().int().positive(),
    requireSameSourceState: z.literal(true),
  }),
  z.strictObject({ kind: z.literal("operator-only"), reason: z.string().min(1) }),
  z.strictObject({ kind: z.literal("unprovable"), reason: z.string().trim().min(1) }),
]);

export const TransactionOutcomeSchema = z.discriminatedUnion("disposition", [
  z.strictObject({
    disposition: z.literal("committed"),
    proofSource: CommittedWriteProofSourceSchema,
    proof: SchemaBoundEvidenceValueSchema,
    output: SchemaBoundEvidenceValueSchema,
    confirmedAt: IsoInstantSchema,
  }),
  z.strictObject({
    disposition: z.literal("already-present"),
    proofSource: AlreadyPresentProofSourceSchema,
    proof: SchemaBoundEvidenceValueSchema,
    output: SchemaBoundEvidenceValueSchema,
    observedAt: IsoInstantSchema,
  }),
]);

export const DryRunProbeObservationSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("durable-intent"),
    status: DurableWriteDispositionSchema,
    proof: SchemaBoundEvidenceValueSchema,
    output: SchemaBoundEvidenceValueSchema,
  }),
  z.strictObject({
    state: z.literal("present"),
    proof: SchemaBoundEvidenceValueSchema,
    output: SchemaBoundEvidenceValueSchema,
  }),
  z.strictObject({ state: z.literal("absent"), evidence: AbsentEvidenceSchema }),
  z.strictObject({
    state: z.literal("not-required"),
    reason: z.enum(["policy-retries-and-recovery-only", "preview-only-sample"]),
  }),
]);

export const TransactionDryRunPreviewSchema = z.strictObject({
  kind: z.literal("transaction-dry-run-preview"),
  nodeId: z.string().min(1),
  probe: DryRunProbeObservationSchema,
  outcome: z.discriminatedUnion("state", [
    z.strictObject({
      state: z.literal("would-prepare"),
      prepare: z.strictObject({ schemaHash: FingerprintSchema, value: JsonValueSchema }),
      subject: z.discriminatedUnion("state", [
        z.strictObject({ state: z.literal("match"), evidence: SubjectEvidenceSchema }),
        z.strictObject({
          state: z.literal("mismatch"),
          expected: SubjectEvidenceSchema,
          observed: SubjectEvidenceSchema,
        }),
        z.strictObject({ state: z.literal("unscoped"), reviewedReasonId: z.string().min(1) }),
      ]),
    }),
    z.strictObject({
      state: z.literal("already-present"),
      proofSource: AlreadyPresentProofSourceSchema,
    }),
  ]),
  observedAt: IsoInstantSchema,
});
export type TransactionDryRunPreview = z.infer<typeof TransactionDryRunPreviewSchema>;

export type TransactionOutcome = z.infer<typeof TransactionOutcomeSchema>;
