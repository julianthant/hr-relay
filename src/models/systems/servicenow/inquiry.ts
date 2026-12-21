import { z } from "zod";
import { NamedArtifactFileNameSchema } from "../../artifacts/artifacts.js";
import { OcrSourceUploadSchema } from "../../ocr/review.js";
import { OCR_INPUT_EXAMPLE } from "../../workflows/ocr/input.js";
import { FingerprintSchema, type Fingerprint } from "../../../rules/identity/ids.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";

export const InquiryTargetSchema = z.strictObject({
  document: OcrSourceUploadSchema.shape.artifact,
  fileName: NamedArtifactFileNameSchema.regex(/\.pdf$/iu),
});
export type InquiryTarget = z.output<typeof InquiryTargetSchema>;
export const InquiryTicketSchema = z.string().regex(/^HRC\d{6,}$/u);
export const InquiryObservedAttachmentSchema = InquiryTargetSchema.extend({ ticketNumber: InquiryTicketSchema });
export const InquiryProofSchema = z.strictObject({
  ticketNumber: InquiryTicketSchema,
  attachment: InquiryTargetSchema.shape.document.extend({ fileName: InquiryTargetSchema.shape.fileName, ticketNumber: InquiryTicketSchema }),
  submission: z.strictObject({ ticketNumber: InquiryTicketSchema, bindingDigest: FingerprintSchema }).optional(),
}).refine(value => value.ticketNumber === value.attachment.ticketNumber, "The attachment belongs to another ticket.")
  .refine(value => value.submission === undefined || value.submission.ticketNumber === value.ticketNumber, "The submission created another ticket.");
export type InquiryProof = z.output<typeof InquiryProofSchema>;
export const InquiryVerdictSchema = probeVerdictSchema(InquiryProofSchema);
export const inquiryExample = InquiryTargetSchema.parse({ document: OCR_INPUT_EXAMPLE.document, fileName: "Oaths.pdf" });
export const inquiryProofExample = InquiryProofSchema.parse({ ticketNumber: "HRC0000001",
  attachment: { ...inquiryExample.document, fileName: inquiryExample.fileName, ticketNumber: "HRC0000001" },
  submission: { ticketNumber: "HRC0000001", bindingDigest: "b".repeat(64) } });
export const inquirySubject = { kind: "none", reason: "One HR inquiry covers the complete reviewed PDF, without a single employee target." } as const;
export const inquiryErrors = ["OATH_INQUIRY_UNPROVED"] as const;
export const inquiryScenarios: readonly [string, ...string[]] = ["oath-upload/inquiry", "oath-upload/unknown"];
export function sameInquiry(target: InquiryTarget, proof: InquiryProof) {
  const { ticketNumber: _ticketNumber, fileName, ...document } = proof.attachment;
  return target.fileName === fileName && canonicalJsonStringify(target.document) === canonicalJsonStringify(document);
}
export function matchesHeldInquiry(target: InquiryTarget, proof: InquiryProof, heldBindingDigest?: Fingerprint) {
  return heldBindingDigest !== undefined && proof.submission?.bindingDigest === heldBindingDigest && sameInquiry(target, proof);
}
