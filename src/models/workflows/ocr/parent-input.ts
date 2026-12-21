import { z } from "zod";
import { OcrFormTypeSchema } from "../../ocr/form-registry.js";
import { ItemIdSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { OcrPageInputSchema } from "./source-manifest.js";
import { OcrWorkbookRosterEvidenceSchema } from "./roster.js";
import { ManualOcrAssertionSchema } from "../ocr-page/input.js";
import { OcrSourceUploadSchema } from "../../ocr/review.js";

export const OcrSubscriptionReadingSchema = z.strictObject({ kind: z.literal("subscription") });
export const OcrManualReadingSchema = z.strictObject({
  kind: z.literal("manual"), actorId: z.string().min(1), assertions: z.array(ManualOcrAssertionSchema).min(1),
});
export const OcrParentInputSchema = z.strictObject({
  sourceRunId: RunIdSchema.optional(),
  approval: z.enum(["review-only", "release"]).default("review-only"),
  document: OcrPageInputSchema.shape.document,
  fileName: OcrSourceUploadSchema.shape.fileName.optional(),
  readingId: ItemIdSchema,
  formType: OcrFormTypeSchema,
  roster: OcrWorkbookRosterEvidenceSchema.nullable(),
  rosterChoice: z.enum(["not-required", "required"]).default("not-required"),
  extractWithOcr: z.boolean().optional(),
  reading: z.discriminatedUnion("kind", [OcrSubscriptionReadingSchema, OcrManualReadingSchema]),
});
