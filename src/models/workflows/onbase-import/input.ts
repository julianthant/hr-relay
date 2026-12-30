import type { z } from "zod";
import { OcrParentInputSchema, OCR_INPUT_EXAMPLE } from "../ocr/input.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const ONBASE_IMPORT_HOSTS: readonly string[] = Object.freeze(["onbase-import", "onbase-import-members"]);

export const OnbaseImportInputSchema = OcrParentInputSchema.omit({ sourceRunId: true, formType: true, approval: true });
const canonical = OnbaseImportInputSchema.extend({ rosterChoice: OnbaseImportInputSchema.shape.rosterChoice.removeDefault() });
const { sourceRunId: _source, formType: _form, approval: _approval, ...example } = OCR_INPUT_EXAMPLE;
export const OnbaseImportCanonicalInput = defineCanonicalInput(OnbaseImportInputSchema, canonical, [example]);
export type OnbaseImportInput = z.output<typeof OnbaseImportInputSchema>;
