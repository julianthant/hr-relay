import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationTargetSchema } from "../../ui/ucpath-compensation.js";
import { CompensationVerdictSchema, compensationProofExample } from "./match-compensation.js";

export const UcpathVerifyCompensation = defineTaskContract({ id: taskId("ucpath/verify-compensation"), title: "Verify compensation receipt", effect: "read",
  input: CompensationTargetSchema, output: CompensationVerdictSchema, errorCodes: ["unexpected-page-state"],
  subject: { kind: "none", reason: "The independent receipt read matches transaction ID, employee and record to the exact retained prepared target" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" }, scenarios: ["comp-update/transaction"],
  example: { state: "present", proof: compensationProofExample },
});
