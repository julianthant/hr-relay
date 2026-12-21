import { z } from "zod";
import { ManualOcrAssertionSchema, ManualOcrDraftAssertionSchema, OCR_PAGE_EXAMPLE } from "../ocr-page/input.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { PDF_PAGE_LIMIT } from "../../processing/extraction/extract-pdf-pages.js";
import { OcrManualReadingSchema, OcrParentInputSchema, OcrSubscriptionReadingSchema } from "./parent-input.js";

export { OcrParentInputSchema };

export const OcrInputSchema = OcrParentInputSchema.extend({
  assertedPageCount: z.number().int().min(1).max(PDF_PAGE_LIMIT).optional(),
  reading: z.discriminatedUnion("kind", [
    OcrSubscriptionReadingSchema,
    OcrManualReadingSchema.extend({ assertions: z.array(z.union([ManualOcrAssertionSchema, ManualOcrDraftAssertionSchema])).min(1) }),
  ]),
});
export const OcrCanonicalInputSchema = OcrInputSchema.extend({ approval: OcrInputSchema.shape.approval.removeDefault(), rosterChoice: OcrInputSchema.shape.rosterChoice.removeDefault() });
export const OCR_INPUT_EXAMPLE = OcrParentInputSchema.parse({
  document: OCR_PAGE_EXAMPLE.page.document, readingId: OCR_PAGE_EXAMPLE.page.readingId,
  formType: "emergency-contact", roster: null, reading: { kind: "subscription" } });
export const OcrCanonicalInput = defineCanonicalInput(OcrInputSchema, OcrCanonicalInputSchema, [OCR_INPUT_EXAMPLE]);

export const usesOcrProvider = (input: Pick<z.output<typeof OcrInputSchema>, "reading" | "extractWithOcr">): boolean =>
  input.extractWithOcr !== false && input.reading.kind === "subscription";
