import { expect, it } from "vitest";
import { QueueBaseFields } from "../../../../src/models/dashboard/queue-surface.js";
import { inquiryExample, inquiryProofExample, InquiryProofSchema, sameInquiry, staffCheckCardLine, staffInquiry } from "../../../../src/models/systems/servicenow/inquiry.js";
import { SubmitInquiry } from "../../../../src/models/systems/servicenow/submit-inquiry.js";

it("lets no found ticket settle a parked inquiry", () => {
  const { attemptAttribution, savedRecovery, idempotency } = SubmitInquiry.writeSafety;
  expect(attemptAttribution).toBeUndefined();
  expect(savedRecovery).toBeUndefined();
  expect(idempotency).toMatchObject({ repeat: "forbidden", recoveryAbsence: { kind: "unprovable" } });
});

it("accepts a receipt only for the submitted PDF and file name", () => {
  const { matchesRetainedProof } = SubmitInquiry.writeSafety;
  expect(matchesRetainedProof?.(inquiryExample, inquiryProofExample)).toBe(true);
  expect(matchesRetainedProof?.({ ...inquiryExample, fileName: "Other.pdf" }, inquiryProofExample)).toBe(false);
});

it("records a staff check only with an HRC ticket number, a named person and the reviewed PDF", () => {
  const at = "2026-11-02T12:00:00.000Z";
  const proof = staffInquiry(inquiryExample, "Checked by staff · HRC0012345 · Sample staff", at);
  expect(proof).toMatchObject({ kind: "operator-attestation", status: "Checked by staff", checkedBy: "Sample staff", checkedAt: at, ticketNumber: "HRC0012345" });
  expect(sameInquiry(inquiryExample, proof)).toBe(true);
  expect(staffInquiry(inquiryExample, "Checked by staff · HRC0012345 ·  Sample staff ", at)).toEqual(proof);
  expect(() => InquiryProofSchema.parse({ ...proof, checkedBy: " Sample staff " })).toThrow();
  expect(() => staffInquiry(inquiryExample, "Checked by staff · HRC12345 · Sample staff", at)).toThrow();
  expect(() => staffInquiry(inquiryExample, "Checked by staff · HRC0012345 ·  ", at)).toThrow();
  expect(() => staffInquiry(inquiryExample, "Saved", at)).toThrow();
});

it("keeps the Queue card line of the longest accepted staff check within the served card limit", () => {
  const at = "2026-11-02T12:00:00.000Z";
  const longest = staffInquiry(inquiryExample, `Checked by staff · HRC${"9".repeat(20)} · ${"Sample staff ".repeat(20).trim()}`, at);
  expect(QueueBaseFields.cardLine.parse(staffCheckCardLine(longest))).toBe(`Checked by staff · HRC${"9".repeat(20)}`);
  expect(() => staffInquiry(inquiryExample, `Checked by staff · HRC${"9".repeat(21)} · Sample staff`, at)).toThrow();
});
