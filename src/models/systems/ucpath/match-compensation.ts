import { PERSON_LOOKUP_EXAMPLE_EID } from "../../workflows/person-lookup/input.js";
import { taskId } from "../../../rules/identity/ids.js";
import { probeVerdictSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationProofSchema, CompensationTargetSchema, type CompensationTarget } from "../../ui/ucpath-compensation.js";

export const CompensationVerdictSchema = probeVerdictSchema(CompensationProofSchema);
export const compensationTargetExample = CompensationTargetSchema.parse({ emplId: PERSON_LOOKUP_EXAMPLE_EID, expectedName: "Lee, Jordan", emplRecord: "0", positionNumber: "40012345",
  effectiveDate: "06/11/2026", oldRate: 18, newRate: 18.25, action: "PAY", actionReason: "EQU", comments: "Pay Increase to $18.25 based on 10 weeks in STDT 3 position effective 6/11/2026." });
export const compensationProofExample = CompensationProofSchema.parse({ ...compensationTargetExample, kind: "ucpath-paypath-compensation", transactionId: "P1234567",
  workflowStatus: "Submitted", requestStatus: "Pending Approval", source: "paypath-linked-saved-detail-read" });
export function compensationKey(input: CompensationTarget): string { return ["ucpath:paypath-compensation", input.emplId, input.emplRecord].join("|"); }
export const UcpathMatchCompensation = defineTaskContract({
  id: taskId("ucpath/match-compensation"), title: "Probe compensation transaction", effect: "read", input: CompensationTargetSchema, output: CompensationVerdictSchema,
  errorCodes: ["unexpected-page-state"], subject: { kind: "none", reason: "The PayPath read verifies the exact displayed employee, record, position and name before reading transaction status" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" }, scenarios: ["comp-update/transaction"],
  example: { state: "unknown", reason: "An existing PayPath request requires reconciliation", observedAt: "2026-08-03T18:00:00.000Z" },
});
