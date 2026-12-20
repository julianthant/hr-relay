import { z } from "zod";
import { NonNegativeIntSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { childRunOutcomeSchema } from "../../workflow/graph.js";
import { OnbaseResultSchema } from "../onbase/result.js";
import { OcrApprovalReferenceSchema } from "../ocr/result.js";

const result = z.strictObject({
  approval: OcrApprovalReferenceSchema,
  members: z.array(childRunOutcomeSchema(OnbaseResultSchema)),
});

export const ReadOnbaseImportResult = defineTaskContract({
  id: taskId("workflow:onbase-import/read-result"),
  title: "Account for approved OnBase pages",
  effect: "read", input: result.extend({ approvedCount: NonNegativeIntSchema }), output: result,
  errorCodes: ["OCR_REVIEW_REFUSED"],
  subject: { kind: "none", reason: "Accounts for the retained filing outcomes of an approved PDF." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" },
  provenance: { default: "derived" },
  scenarios: [],
  example: { approval: { snapshotId: "00000000-0000-4000-8000-000000000001",
    sourceRunId: "00000000-0000-4000-8000-000000000002", revision: 1, digest: "a".repeat(64) },
    members: [] },
});
