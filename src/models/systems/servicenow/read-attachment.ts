import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { InquiryTargetSchema, inquiryExample, inquirySubject, inquiryErrors, inquiryScenarios } from "./inquiry.js";

export const ReadAttachment = defineTaskContract({
  id: taskId("servicenow/read-attachment"), title: "Check the reviewed PDF", effect: "read",
  input: InquiryTargetSchema.extend({ preview: z.boolean() }), output: InquiryTargetSchema, artifacts: "content-addressed",
  subject: inquirySubject, errorCodes: inquiryErrors, scenarios: inquiryScenarios, example: inquiryExample,
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
});
