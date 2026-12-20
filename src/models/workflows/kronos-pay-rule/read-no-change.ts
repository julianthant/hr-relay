import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { PayRulePlanSchema } from "./election.js";
import { ReadElection } from "./read-election.js";

export const ReadNoChange = defineTaskContract({
  id: taskId("workflow:kronos-pay-rule/read-no-change"), title: "Record why no update is needed", effect: "read",
  input: PayRulePlanSchema.options[0], output: z.strictObject({ state: z.literal("skipped"), plan: PayRulePlanSchema.options[0] }),
  errorCodes: ["WORKBOOK_INVALID"], subject: { kind: "none", reason: "Retains a skipped election without a New Kronos visit" },
  freshness: { defaultMaxAgeMs: Infinity, defaultOverride: "forbidden" }, provenance: { default: "derived" },
  scenarios: ["kronos-pay-rule/election"], example: { state: "skipped", plan: PayRulePlanSchema.options[0].parse(ReadElection.example) },
});
