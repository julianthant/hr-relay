import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";

export const ReadStandaloneOcrReview = defineTaskContract({
  id: taskId("workflow:standalone-ocr/read-review"), title: "Confirm reviewable records", effect: "read",
  input: z.strictObject({ recordCount: z.number().int().nonnegative() }),
  output: z.strictObject({ state: z.literal("reviewed") }),
  errorCodes: ["OCR_NO_REVIEWABLE_RECORDS", "OCR_REVIEW_REFUSED"],
  subject: { kind: "none", reason: "checks the delegated PDF review result" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" },
  provenance: { default: "derived" },
  scenarios: [],
  example: { state: "reviewed" },
});
