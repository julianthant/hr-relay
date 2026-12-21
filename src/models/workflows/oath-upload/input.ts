import { defineCanonicalInput } from "../../workflow/canonical-input.js";
import { InquiryTargetSchema, inquiryExample } from "../../systems/servicenow/inquiry.js";
import { OcrParentInputSchema, OCR_INPUT_EXAMPLE } from "../ocr/input.js";

export const OathUploadInputSchema = OcrParentInputSchema.omit({ sourceRunId: true, formType: true, approval: true, extractWithOcr: true })
  .extend(InquiryTargetSchema.shape);
const canonical = OathUploadInputSchema.extend({ rosterChoice: OathUploadInputSchema.shape.rosterChoice.removeDefault() });
export const OathUploadCanonicalInput = defineCanonicalInput(OathUploadInputSchema, canonical,
  [{ ...inquiryExample, readingId: OCR_INPUT_EXAMPLE.readingId, roster: null, reading: { kind: "subscription" } }]);
