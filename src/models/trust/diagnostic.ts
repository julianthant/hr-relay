import { DeclaredActionIdentitySchema } from "../workflow/operation-action-identity.js";
import { z } from "zod";
import {
  ActorIdSchema,
  ArtifactIdSchema,
  DiagnosticBundleIdSchema,
  FailureIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  RunIdSchema,
} from "../../rules/identity/ids.js";
import { RedactionResultSchema } from "../../rules/redaction/redaction.js";

export const CapturedImageMediaTypeSchema = z.enum(["image/png", "image/jpeg"]);
export const DiagnosticArtifactSensitivitySchema = z.enum(["redacted", "restricted"]);

export const DiagnosticSummaryKindSchema = z.enum(["network-summary", "console-summary"]);

export const DiagnosticAttachmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("screenshot"),
    artifactId: ArtifactIdSchema,
    mediaType: CapturedImageMediaTypeSchema,
    byteLength: z.number().int().nonnegative(),
    digest: FingerprintSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sensitivity: DiagnosticArtifactSensitivitySchema,
  }),
  z.strictObject({
    kind: z.literal("accessibility-excerpt"),
    artifactId: ArtifactIdSchema,
    mediaType: z.literal("text/yaml"),
    byteLength: z.number().int().nonnegative(),
    digest: FingerprintSchema,
    sensitivity: z.literal("redacted"),
  }),
  z.strictObject({
    kind: DiagnosticSummaryKindSchema,
    artifactId: ArtifactIdSchema,
    mediaType: z.literal("application/json"),
    byteLength: z.number().int().nonnegative(),
    digest: FingerprintSchema,
    sensitivity: z.literal("redacted"),
  }),
]);

const DiagnosticOriginSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("failure"), failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("unexpected-state"), failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("subject-mismatch"), failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("recovery-park"), failureId: FailureIdSchema }),
  z.strictObject({ kind: z.literal("operator-request"), requestedBy: ActorIdSchema }),
]);

export const DiagnosticBundleSchema = z.strictObject({
  bundleId: DiagnosticBundleIdSchema,
  runId: RunIdSchema,
  origin: DiagnosticOriginSchema,
  operation: DeclaredActionIdentitySchema.optional(),
  createdAt: IsoInstantSchema,
  contentDigest: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  descriptorFingerprint: FingerprintSchema,
  redaction: RedactionResultSchema,
  attachments: z.array(DiagnosticAttachmentSchema).max(20),
  availability: z.strictObject({ state: z.literal("purged"), at: IsoInstantSchema, reason: z.literal("retention") }).optional(),
  retention: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("ordinary"), purgeAfter: IsoInstantSchema }),
    z.strictObject({ kind: z.literal("pinned"), reason: z.enum(["knowledge", "fix", "write-recovery"]) }),
  ]),
}).superRefine((bundle, context) => {
  if (bundle.operation !== undefined && (bundle.operation.runId !== bundle.runId || bundle.operation.definitionFingerprint !== bundle.descriptorFingerprint)) context.addIssue({ code: "custom", path: ["operation"], message: "diagnostic operation must belong to its exact run and definition" });
  const artifactIds = bundle.attachments.map(({ artifactId }) => artifactId);
  if (new Set(artifactIds).size !== artifactIds.length) {
    context.addIssue({ code: "custom", path: ["attachments"], message: "diagnostic attachment artifact ids must be unique" });
  }
});

export type DiagnosticBundle = z.infer<typeof DiagnosticBundleSchema>;
