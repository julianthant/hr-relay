import { z } from "zod";
import { OcrParentInputSchema, OCR_INPUT_EXAMPLE } from "../ocr/input.js";
import { defineCanonicalInput } from "../../workflow/canonical-input.js";

export const CONTACT_FILING_HOSTS: readonly string[] = Object.freeze(["emergency-contact", "emergency-contact-members"]);

export const OnbaseFilingPickSchema = z.enum(["file", "skip"]);
export const EmergencyContactInputSchema = OcrParentInputSchema.omit({ sourceRunId: true, formType: true, approval: true }).extend({ onbaseFiling: OnbaseFilingPickSchema });
const EmergencyContactCanonicalValueSchema = EmergencyContactInputSchema.extend({ rosterChoice: EmergencyContactInputSchema.shape.rosterChoice.removeDefault() });
const { sourceRunId: _sourceRunId, formType: _formType, approval: _approval, ...example } = OCR_INPUT_EXAMPLE;
export const EmergencyContactCanonicalInput = defineCanonicalInput(EmergencyContactInputSchema, EmergencyContactCanonicalValueSchema, [{ ...example, onbaseFiling: "file" }]);

export function emergencyContactOcrInput({ onbaseFiling: _onbaseFiling, rosterChoice: _choice, ...document }: z.output<typeof EmergencyContactInputSchema>) {
  return { ...document, formType: "emergency-contact", approval: "release", rosterChoice: "not-required" } as const;
}
