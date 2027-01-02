import { z } from "zod";
import { taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { staffInquiry, InquiryTargetSchema, InquiryProofSchema, inquiryProofExample, inquiryErrors, inquiryScenarios, sameInquiry, type InquiryProof, type InquiryTarget } from "./inquiry.js";

const check = { taskId: TaskIdSchema.parse("servicenow/match-inquiry"), effect: "read" } as const;
const output = z.union([InquiryProofSchema, z.strictObject({ kind: z.literal("submitted") })]);

export const SubmitInquiry = defineTaskContract({
  id: taskId("servicenow/submit-inquiry"), title: "Submit the HR inquiry", effect: "commit", launch: { state: "live" },
  input: InquiryTargetSchema, output, subject: { kind: "none", reviewedReasonId: "document-without-person-scope" },
  errorCodes: inquiryErrors, scenarios: inquiryScenarios, example: inquiryProofExample,
  writeSafety: {
    completion: { kind: "upload-verify", verify: check, proofSchema: InquiryProofSchema,
      unverifiableByPage: { policy: "always-park", reason: "Staff must check the filed ServiceNow ticket and its PDF.",
        operatorAttestationExample: inquiryProofExample, attest: staffInquiry,
        identify: (proof: InquiryProof) => ["servicenow", "inquiry", "ticket", proof.ticketNumber] as const },
      proofFromOutput: (value: z.output<typeof output>) => InquiryProofSchema.parse(value),
      proofFromPresentProbe: ({ proof }: { proof: unknown }) => InquiryProofSchema.parse(proof), outputFromProof: (proof: InquiryProof) => proof },
    matchesRetainedProof: sameInquiry,
    idempotency: { probe: check,
      key: (target: InquiryTarget) => `servicenow:oath-upload|${InquiryTargetSchema.parse(target).document.sha256}`,
      repeat: "forbidden", recoveryAbsence: { kind: "unprovable", reason: "An absent receipt cannot establish that ServiceNow did not create an inquiry." } },
  },
});
