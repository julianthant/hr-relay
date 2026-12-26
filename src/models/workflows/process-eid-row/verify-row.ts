import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { ProcessEidRowInput, PROCESS_EID_ROW_EXAMPLE } from "./input.js";

export const VerifyProcessEidRow = defineTaskContract({
  id: taskId("workflow:process-eid-row/verify-row"), title: "Check roster row identity", effect: "read",
  input: ProcessEidRowInput, output: ProcessEidRowInput, errorCodes: ["PROCESS_EID_ROSTER_CONFLICT"],
  subject: { kind: "none", reason: "Rejects duplicate roster transactions before UCPath acquisition" },
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["process-eid/duplicate"], example: PROCESS_EID_ROW_EXAMPLE,
});
