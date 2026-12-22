import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { CompensationTimecardReadSchema } from "../../ui/new-kronos-compensation.js";
import { CompensationTargetSchema } from "../../ui/ucpath-compensation.js";
import { compensationTargetExample } from "../../systems/ucpath/match-compensation.js";
import { CompensationEligibleSchema } from "./eligibility.js";
import { CompensationReviewSchema } from "./result.js";

export const CompensationPlanSchema = z.discriminatedUnion("state", [z.strictObject({ state: z.literal("ready"), target: CompensationTargetSchema }), CompensationReviewSchema]);
export const ReadCompensationTransactionPlan = defineTaskContract({ id: taskId("workflow:comp-update/read-transaction-plan"), title: "Plan compensation transaction", effect: "read",
  input: z.strictObject({ eligibility: CompensationEligibleSchema, history: CompensationTimecardReadSchema }), output: CompensationPlanSchema,
  errorCodes: ["INCONSISTENT_INPUTS"], subject: { kind: "none", reason: "The pure plan binds the independently verified job, effective date and New Kronos work history" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "derived" }, scenarios: ["comp-update/work-history"],
  example: { state: "ready", target: compensationTargetExample },
});
