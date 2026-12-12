import { z } from "zod";
import { ActorIdSchema, ArtifactIdSchema, EidSchema, IntakeSessionIdSchema, IsoInstantSchema, ItemIdSchema, PositiveIntSchema, RunIdSchema, StableRecordIdSchema } from "../../rules/identity/ids.js";

export const ExtractedFieldSchema = z.strictObject({
  key: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "extracted field key must be kebab-case"),
  value: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), text: z.string() }),
    z.strictObject({ state: z.literal("absent") }),
  ]),
});
export type ExtractedField = z.infer<typeof ExtractedFieldSchema>;

export const PreviewRecordSchema = z.strictObject({
  recordId: StableRecordIdSchema,
  sourceArtifactId: ArtifactIdSchema,
  page: PositiveIntSchema,
  fields: z.array(ExtractedFieldSchema),
});
export type PreviewRecord = z.infer<typeof PreviewRecordSchema>;

export const ApproveContextSchema = z.strictObject({
  parentRunId: RunIdSchema,
  parentItemId: ItemIdSchema,
  intakeSessionId: IntakeSessionIdSchema,
  sourceArtifactId: ArtifactIdSchema,
  approvedBy: ActorIdSchema,
  approvedAt: IsoInstantSchema,
});
export type ApproveContext = z.infer<typeof ApproveContextSchema>;

export const ApprovedDocumentSeedSchema = z.strictObject({
  sourceArtifactId: ArtifactIdSchema,
  intakeSessionId: IntakeSessionIdSchema,
  context: ApproveContextSchema,
});
export type ApprovedDocumentSeed = z.infer<typeof ApprovedDocumentSeedSchema>;

export const ApprovedDocumentSchema = z.strictObject({
  ...ApprovedDocumentSeedSchema.shape,
  perRecordItemIds: z.array(ItemIdSchema),
});
export type ApprovedDocument = z.infer<typeof ApprovedDocumentSchema>;

export const MemberPlanEntrySchema = z.strictObject({
  recordId: StableRecordIdSchema,
  itemId: ItemIdSchema,
  parentRunId: RunIdSchema,
  delegatedRunId: RunIdSchema,
  sourceArtifactId: ArtifactIdSchema,
  subject: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("eid"), emplId: EidSchema }),
    z.strictObject({ kind: z.literal("name"), name: z.string().min(1) }),
  ]),
});
export type MemberPlanEntry = z.infer<typeof MemberPlanEntrySchema>;
export const CompletionProgramSampleSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("staged-fanout"),
    record: PreviewRecordSchema,
    context: ApproveContextSchema,
    document: ApprovedDocumentSeedSchema,
  }),
  z.strictObject({
    mode: z.literal("complete-then-enqueue"),
    plan: MemberPlanEntrySchema,
  }),
]);
export type CompletionProgramSample = z.infer<typeof CompletionProgramSampleSchema>;
