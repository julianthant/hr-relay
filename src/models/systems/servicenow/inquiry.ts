import { z } from "zod";
import { NamedArtifactFileNameSchema } from "../../artifacts/artifacts.js";
import { OcrSourceUploadSchema } from "../../ocr/review.js";
import { OCR_INPUT_EXAMPLE } from "../../workflows/ocr/input.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

export const InquiryTargetSchema = z.strictObject({
  document: OcrSourceUploadSchema.shape.artifact,
  fileName: NamedArtifactFileNameSchema.regex(/\.pdf$/iu),
});
export type InquiryTarget = z.output<typeof InquiryTargetSchema>;
export const InquiryTicketSchema = z.string().regex(/^HRC\d{6,}$/u);
const SavedDocumentSchema = InquiryTargetSchema.shape.document.omit({ id: true });
export const InquiryObservedAttachmentSchema = z.strictObject({
  document: SavedDocumentSchema, fileName: InquiryTargetSchema.shape.fileName, ticketNumber: InquiryTicketSchema,
});
export const InquiryProofSchema = z.strictObject({
  ticketNumber: InquiryTicketSchema,
  attachment: SavedDocumentSchema.extend({ fileName: InquiryTargetSchema.shape.fileName, ticketNumber: InquiryTicketSchema }),
}).refine(value => value.ticketNumber === value.attachment.ticketNumber, "The attachment belongs to another ticket.");
export type InquiryProof = z.output<typeof InquiryProofSchema>;
export const InquiryVerdictSchema = probeVerdictSchema(InquiryProofSchema);
export const inquiryExample = InquiryTargetSchema.parse({ document: OCR_INPUT_EXAMPLE.document, fileName: "Oaths.pdf" });
function savedInquiry({ document: { id: _id, ...document }, fileName }: InquiryTarget) {
  return { ...document, fileName };
}
export const inquiryProofExample = InquiryProofSchema.parse({ ticketNumber: "HRC0000001",
  attachment: { ...savedInquiry(inquiryExample), ticketNumber: "HRC0000001" } });
export const inquirySubject = { kind: "none", reason: "One HR inquiry covers the complete reviewed PDF, without a single employee target." } as const;
export const inquiryErrors = ["OATH_INQUIRY_UNPROVED"] as const;
export const inquiryScenarios: readonly [string, ...string[]] = ["oath-upload/inquiry", "oath-upload/unknown"];
export function sameInquiry(target: InquiryTarget, proof: InquiryProof) {
  const { ticketNumber: _ticketNumber, ...saved } = proof.attachment;
  return canonicalJsonStringify(savedInquiry(target)) === canonicalJsonStringify(saved);
}
