import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { PayRuleTargetSchema } from "../../ui/new-kronos-pay-rule.js";

export const ELECTION_ROSTER_ID = "overtime-elections-july-2026";
export const ELECTION_FIELDS = Object.freeze([
  "eid", "fullName", "roster.unionCode", "roster.ukgPayRule", "roster.currentElection", "roster.july2026Election", "roster.july2026Updated",
] as const);

export const EmployeeElectionSchema = z.strictObject({
  emplId: EidSchema, name: z.string().trim().min(1), unionCode: z.string().trim(), currentPayRule: z.string().trim(),
  election: z.string().trim(), alreadyUpdated: z.string().trim(),
});
export type EmployeeElection = z.output<typeof EmployeeElectionSchema>;

const decision = EmployeeElectionSchema.pick({ emplId: true, name: true, unionCode: true, currentPayRule: true }).extend({ reason: z.string().min(1) });
export const PayRulePlanSchema = z.discriminatedUnion("state", [
  decision.extend({ state: z.literal("skipped") }),
  decision.extend({ state: z.literal("change"), target: PayRuleTargetSchema }),
]).refine(plan => plan.state === "skipped" || (plan.emplId === plan.target.emplId && plan.currentPayRule === plan.target.currentPayRule));
export type PayRulePlan = z.output<typeof PayRulePlanSchema>;
