import { z } from "zod";
import { OcrParentInputSchema, OCR_INPUT_EXAMPLE } from "../ocr/input.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const ONBASE_IMPORT_WORKFLOW_ID = "onbase-import";

export const OnbaseImportInputSchema = OcrParentInputSchema.pick({
  document: true, fileName: true, readingId: true, reading: true, extractWithOcr: true,
}).extend({ rosterChoice: z.literal("not-required").default("not-required") });

const canonical = OnbaseImportInputSchema.extend({ rosterChoice: OnbaseImportInputSchema.shape.rosterChoice.removeDefault() });

export const OnbaseImportCanonicalInput = defineCanonicalInput(OnbaseImportInputSchema, canonical, [{
  document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId, reading: OCR_INPUT_EXAMPLE.reading,
}]);

export type OnbaseImportInput = z.output<typeof OnbaseImportInputSchema>;
