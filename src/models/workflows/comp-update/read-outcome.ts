import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationResultSchema } from "./result.js";

export const ReadCompensationOutcome = defineTaskContract({ id: taskId("workflow:comp-update/read-outcome"), title: "Confirm compensation outcome", effect: "read",
  input: CompensationResultSchema, output: CompensationResultSchema, errorCodes: ["COMPENSATION_RECONCILE_REQUIRED"],
  subject: { kind: "none", reason: "The final fold refuses a saved or reused receipt whose exact target differs from the requested compensation change" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: ["comp-update/transaction"],
  example: { state: "ineligible", reason: "no-active-job" },
});
