import { IsoInstantSchema, SERVICENOW_TICKET_PATTERN } from "../../../rules/identity/ids.js";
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
const InquiryTicketSchema = z.string().regex(SERVICENOW_TICKET_PATTERN);
const SavedDocumentSchema = InquiryTargetSchema.shape.document.omit({ id: true });
export const InquiryProofSchema = z.strictObject({
  kind: z.literal("operator-attestation"),
  status: z.literal("Checked by staff"),
  checkedBy: z.string().min(1).refine(name => name === name.trim()),
  checkedAt: IsoInstantSchema,
  ticketNumber: InquiryTicketSchema,
  attachment: SavedDocumentSchema.extend({ fileName: InquiryTargetSchema.shape.fileName, ticketNumber: InquiryTicketSchema }),
}).refine(value => value.ticketNumber === value.attachment.ticketNumber, "The attachment belongs to another ticket.");
export type InquiryProof = z.output<typeof InquiryProofSchema>;
export const InquiryVerdictSchema = probeVerdictSchema(InquiryProofSchema);
export const inquiryExample = InquiryTargetSchema.parse({ document: OCR_INPUT_EXAMPLE.document, fileName: "Oaths.pdf" });
function savedInquiry({ document: { id: _id, ...document }, fileName }: InquiryTarget) {
  return { ...document, fileName };
}
export function staffInquiry(input: unknown, reason: string, checkedAt: string) {
  const match = /^Checked by staff · (HRC\d{6,}) · (.+)$/u.exec(reason);
  const ticketNumber = InquiryTicketSchema.parse(match?.[1]);
  return InquiryProofSchema.parse({ kind: "operator-attestation", status: "Checked by staff", checkedBy: match?.[2]?.trim(), checkedAt,
    ticketNumber, attachment: { ...savedInquiry(InquiryTargetSchema.parse(input)), ticketNumber } });
}
export function staffCheckCardLine(proof: InquiryProof) {
  return `Checked by staff · ${proof.ticketNumber}`;
}
export const inquiryProofExample = staffInquiry(inquiryExample, "Checked by staff · HRC0000001 · Sample staff", "2026-01-01T00:00:00.000Z");
export const inquirySubject = { kind: "none", reason: "One HR inquiry covers the complete reviewed PDF, without a single employee target." } as const;
export const inquiryErrors = ["OATH_INQUIRY_UNPROVED"] as const;
export const inquiryScenarios: readonly [string, ...string[]] = ["oath-upload/inquiry", "oath-upload/unknown"];
export function sameInquiry(target: InquiryTarget, proof: InquiryProof) {
  const { ticketNumber: _ticketNumber, ...saved } = proof.attachment;
  return canonicalJsonStringify(savedInquiry(target)) === canonicalJsonStringify(saved);
}
