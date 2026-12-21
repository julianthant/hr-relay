import { expect, it } from "vitest";
import { InquiryProofSchema, inquiryExample, inquiryProofExample } from "../../../../src/models/systems/servicenow/inquiry.js";
import { SubmitInquiry } from "../../../../src/models/systems/servicenow/submit-inquiry.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";

const { matchesRetainedProof } = SubmitInquiry.writeSafety;
const heldBindingDigest = inquiryProofExample.submission?.bindingDigest;

it("refuses a different ticket with the same PDF and filename without evidence linking it to the held submission", () => {
  const otherTicketNumber = "HRC0000002";
  const otherTicketProof = InquiryProofSchema.parse({
    ticketNumber: otherTicketNumber,
    attachment: { ...inquiryProofExample.attachment, ticketNumber: otherTicketNumber },
  });

  expect(otherTicketProof.ticketNumber).not.toBe(inquiryProofExample.ticketNumber);
  expect(SubmitInquiry.writeSafety.matchesRetainedProof?.(inquiryExample, otherTicketProof)).toBe(false);
  expect(matchesRetainedProof?.(inquiryExample, otherTicketProof, heldBindingDigest)).toBe(false);
});

it("accepts a ticket only under the submission that created it", () => {
  expect(heldBindingDigest).toBeDefined();
  expect(matchesRetainedProof?.(inquiryExample, inquiryProofExample, heldBindingDigest)).toBe(true);
  expect(matchesRetainedProof?.(inquiryExample, inquiryProofExample)).toBe(false);
  expect(matchesRetainedProof?.(inquiryExample, inquiryProofExample, FingerprintSchema.parse("f".repeat(64)))).toBe(false);
});

it("rejects a submission link that names another ticket", () => {
  const submission = { ticketNumber: "HRC0000002", bindingDigest: heldBindingDigest };
  const parsed = InquiryProofSchema.safeParse({ ...inquiryProofExample, submission });
  expect(parsed.error?.issues.map(issue => issue.message)).toEqual(["The submission created another ticket."]);
});
