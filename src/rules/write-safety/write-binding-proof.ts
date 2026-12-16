import { sha256Hex } from "../validation/sha256.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, LeaseIdSchema, ObservationIdSchema, PageStateIdSchema, PositiveIntSchema, RunIdSchema, TaskIdSchema, WriteBindingProofIdSchema } from "../identity/ids.js";
import { UnscopedCommitReasonIdSchema } from "../../models/write-safety/unscoped-commit.js";
import { SubjectEvidenceSchema } from "./write-safety-primitives.js";

const SpanPathSchema = z.string().regex(
  /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/,
  "span path must be slash-delimited kebab-case",
);

export const SubjectProofSchema = z.strictObject({
  kind: z.literal("subject-match"),
  version: z.literal(1),
  proofId: WriteBindingProofIdSchema,
  runId: RunIdSchema,
  attempt: PositiveIntSchema,
  leaseId: LeaseIdSchema,
  taskId: TaskIdSchema,
  observationId: ObservationIdSchema,
  pageStateId: PageStateIdSchema,
  expected: SubjectEvidenceSchema,
  observed: SubjectEvidenceSchema,
  match: z.literal("match"),
  observedAt: IsoInstantSchema,
  afterPrepareSpanPath: SpanPathSchema,
}).superRefine((proof, context) => {
  if (canonicalJsonStringify(proof.expected) !== canonicalJsonStringify(proof.observed)) {
    context.addIssue({ code: "custom", path: ["observed"], message: "subject-match proof requires identical expected and observed binding evidence" });
  }
});

export const UnscopedBindingProofSchema = z.strictObject({
  kind: z.literal("unscoped"),
  version: z.literal(1),
  proofId: WriteBindingProofIdSchema,
  runId: RunIdSchema,
  attempt: PositiveIntSchema,
  leaseId: LeaseIdSchema,
  taskId: TaskIdSchema,
  pageStateId: PageStateIdSchema,
  reviewedReasonId: UnscopedCommitReasonIdSchema,
  observedAt: IsoInstantSchema,
  afterPrepareSpanPath: SpanPathSchema,
});

export const WriteBindingProofSchema = z.discriminatedUnion("kind", [
  SubjectProofSchema,
  UnscopedBindingProofSchema,
]);

export const IdempotencyKeySchema = z.string().min(1).max(512).superRefine((key, context) => {
  if (key !== key.trim()) context.addIssue({ code: "custom", message: "idempotency key may not have leading or trailing whitespace" });
  if ([...key].some((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint <= 31 || codePoint === 127);
  })) {
    context.addIssue({ code: "custom", message: "idempotency key may not contain control characters" });
  }
});

export function deriveIdempotencyKeyDigest(systemInput: unknown, keyInput: unknown): string {
  const system = BrowserSystemIdSchema.parse(systemInput);
  const key = IdempotencyKeySchema.parse(keyInput);
  return FingerprintSchema.parse(sha256Hex(`hrauto:permanent-write-key:v1\0${system}\0${key}`));
}

export function deriveWriteBindingProofDigest(proofInput: unknown): string {
  const proof = WriteBindingProofSchema.parse(proofInput);
  return FingerprintSchema.parse(sha256Hex(`hrauto:write-binding-proof:v1\0${canonicalJsonStringify(proof)}`));
}
