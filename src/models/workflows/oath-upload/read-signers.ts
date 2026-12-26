import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { childRunOutcomeSchema } from "../../workflow/graph.js";
import { OathSignatureResultSchema } from "../oath-signature/result.js";
import { OcrApprovedSnapshotSchema } from "../../ocr/review.js";
import { OcrApprovalReferenceSchema } from "../ocr/result.js";
import { InquiryTargetSchema, inquiryExample } from "../../systems/servicenow/inquiry.js";

export const ReadSigners = defineTaskContract({ id: taskId("workflow:oath-upload/read-signers"), title: "Verify every approved signer", effect: "read",
  input: z.strictObject({ snapshot: OcrApprovedSnapshotSchema, approval: OcrApprovalReferenceSchema, target: InquiryTargetSchema,
    members: z.array(childRunOutcomeSchema(OathSignatureResultSchema)), preview: z.boolean() }),
  output: InquiryTargetSchema, errorCodes: ["OATH_SIGNERS_UNVERIFIED"],
  subject: { kind: "none", reason: "Checks the ordered outcomes of every approved signer before opening ServiceNow." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: [], example: inquiryExample,
});
