import { expect, it } from "vitest";
import { inquiryExample, inquiryProofExample } from "../../../../src/models/systems/servicenow/inquiry.js";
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
