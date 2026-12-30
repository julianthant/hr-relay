import { z } from "zod";
import { EidSchema, taskId } from "../../../rules/identity/ids.js";
import { WorkbookReferenceReadSchema } from "../../processing/workbooks/read-reference.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { PayRulePlanSchema } from "./election.js";

const input = z.strictObject({ emplId: EidSchema, sources: WorkbookReferenceReadSchema.shape.sources.min(1) });
export type ElectionReadInput = z.output<typeof input>;

export const ReadElection = defineTaskContract({
  id: taskId("workflow:kronos-pay-rule/read-election"), title: "Determine the overtime election", effect: "read",
  input, output: PayRulePlanSchema, errorCodes: ["WORKBOOK_INVALID"],
  subject: { kind: "none", reason: "Matches one exact employee ID to the captured election worksheet and calculates the proposed rule" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["kronos-pay-rule/election"],
  example: { state: "skipped", emplId: "10000001", name: "Example, Alex", unionCode: "SX", currentPayRule: "SX-8-OT-30", reason: "Current rule matches the election" },
});
