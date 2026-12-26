import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { InquiryTargetSchema, inquiryExample, inquirySubject, inquiryErrors, inquiryScenarios } from "./inquiry.js";

export const StageInquiry = defineTaskContract({
  id: taskId("servicenow/stage-inquiry"), title: "Prepare the HR inquiry", effect: "prepare", checkpoint: "in-memory-only",
  input: InquiryTargetSchema, output: InquiryTargetSchema.extend({ stagedPageState: z.literal("servicenow.inquiry.ready") }),
  subject: inquirySubject, errorCodes: inquiryErrors, scenarios: inquiryScenarios,
  example: { ...inquiryExample, stagedPageState: "servicenow.inquiry.ready" },
});
