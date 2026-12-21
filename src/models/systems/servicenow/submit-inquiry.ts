import { taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { InquiryTargetSchema, InquiryProofSchema, inquiryProofExample, inquiryErrors, inquiryScenarios, matchesHeldInquiry, type InquiryProof, type InquiryTarget } from "./inquiry.js";

export const SubmitInquiry = defineTaskContract({
  id: taskId("servicenow/submit-inquiry"), title: "Submit the HR inquiry", effect: "commit",
  input: InquiryTargetSchema, output: InquiryProofSchema, subject: { kind: "none", reviewedReasonId: "document-without-person-scope" },
  errorCodes: inquiryErrors, scenarios: inquiryScenarios, example: inquiryProofExample,
  writeSafety: {
    completion: { kind: "receipt", proofSchema: InquiryProofSchema, proofFromOutput: (proof: InquiryProof) => proof,
      proofFromPresentProbe: ({ proof }: { proof: InquiryProof }) => proof, outputFromProof: (proof: InquiryProof) => proof },
    matchesRetainedProof: matchesHeldInquiry,
    idempotency: { probe: { taskId: TaskIdSchema.parse("servicenow/match-inquiry"), effect: "read" },
      key: (target: InquiryTarget) => `servicenow:oath-upload|${InquiryTargetSchema.parse(target).document.sha256}`,
      repeat: "forbidden", recoveryAbsence: { kind: "unprovable", reason: "An absent receipt cannot establish that ServiceNow did not create an inquiry." } },
  },
});
