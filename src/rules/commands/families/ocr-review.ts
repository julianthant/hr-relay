import { z } from "zod";
import { OcrReviewRecordSchema, OcrOperatorPagesSchema } from "../../../models/ocr/review-record.js";
import { PositiveIntSchema, RunIdSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const OcrRecordToggleCommandKindSchema = z.enum(["discard-ocr-record", "restore-ocr-record"]);

export const OcrReviewCommandRequestSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("ocr-review"), type: z.literal("correct-ocr-record"),
    target: z.strictObject({ runId: RunIdSchema, expectedRevision: PositiveIntSchema }),
    payload: OcrReviewRecordSchema.pick({ recordId: true, fields: true, assertedEid: true, contactAddress: true }).extend({ pages: OcrOperatorPagesSchema.optional() }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("ocr-review"), type: OcrRecordToggleCommandKindSchema,
    target: z.strictObject({ runId: RunIdSchema, expectedRevision: PositiveIntSchema }),
    payload: z.strictObject({ recordId: OcrReviewRecordSchema.shape.recordId }) }),
  z.strictObject({ ...CommandEnvelopeFields, family: z.literal("ocr-review"), type: z.literal("add-ocr-record"),
    target: z.strictObject({ runId: RunIdSchema, expectedRevision: PositiveIntSchema }),
    payload: z.strictObject({ pages: OcrOperatorPagesSchema }) }),
]);
