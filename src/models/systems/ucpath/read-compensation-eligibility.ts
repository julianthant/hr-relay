import { z } from "zod";
import { EidSchema, taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationEligibilitySchema } from "../../workflows/comp-update/eligibility.js";

export const UcpathReadCompensationEligibility = defineTaskContract({ id: taskId("ucpath/read-compensation-eligibility"), title: "Verify compensation eligibility", effect: "read",
  input: z.strictObject({ emplId: EidSchema }), output: CompensationEligibilitySchema, errorCodes: ["unexpected-page-state", "INCONSISTENT_INPUTS", "BROWSER_SCREENSHOT_CAPTURE_FAILED"],
  subject: { kind: "none", reason: "Person Org and all four Workforce history tabs independently prove the displayed employee before deriving the eligible job" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" }, scenarios: ["comp-update/eligibility"],
  example: { state: "ineligible", reason: "no-active-job" },
});
