import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { InquiryTargetSchema, InquiryVerdictSchema, inquiryProofExample, inquirySubject, inquiryErrors, inquiryScenarios } from "./inquiry.js";

export const MatchInquiry = defineTaskContract({
  id: taskId("servicenow/match-inquiry"), title: "Check for the recorded inquiry", effect: "read",
  input: InquiryTargetSchema, output: InquiryVerdictSchema, subject: inquirySubject, errorCodes: inquiryErrors, scenarios: inquiryScenarios,
  example: { state: "present", proof: inquiryProofExample },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
});
