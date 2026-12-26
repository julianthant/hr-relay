import { PAY_RULE_EFFECTIVE_DATE } from "../../models/ui/new-kronos-pay-rule.js";
import { EmployeeElectionSchema, PayRulePlanSchema, type EmployeeElection, type PayRulePlan } from "../../models/workflows/kronos-pay-rule/election.js";
import { swapPayRule } from "./pay-rule-code.js";

function electionTarget(election: string, union: string) {
  switch (election.toLowerCase()) {
    case "cash":
    case "switch to cash": return { code: "OT", reason: "Employee elected cash" };
    case "ct":
    case "comp time": return { code: "CT", reason: "Employee elected comp time" };
    case "none": return { reason: "Employee elected NONE" };
    case "": {
      if (["HX", "CX", "SV", "SX", "RP"].includes(union)) return { code: "OT", reason: "Blank election defaults to overtime pay for this union" };
      if (["K6", "RX", "TX"].includes(union)) return { reason: "Previous election continues for this union" };
      return { reason: "Check the unknown union code in the roster" };
    }
    default: return { reason: "Correct the unrecognized election in the roster" };
  }
}

export function electionPlan(row: EmployeeElection): PayRulePlan {
  const { emplId, name, unionCode, currentPayRule, election, alreadyUpdated } = EmployeeElectionSchema.parse(row);
  const employee = { emplId, name, unionCode, currentPayRule };
  const skip = (reason: string) => PayRulePlanSchema.parse({ ...employee, state: "skipped", reason });
  if (!currentPayRule || currentPayRule.startsWith("N/A")) return skip("Employee is outside UKG");
  if (alreadyUpdated.toLowerCase() === "yes") return skip("Timekeeping is already updated");
  const newPayRule = swapPayRule(currentPayRule);
  if (newPayRule === undefined) return skip("Check the pay rule format in the roster");
  const requested = electionTarget(election, unionCode);
  if (requested.code === undefined) return skip(requested.reason);
  if (currentPayRule.includes(`-${requested.code}-`)) return skip("Current rule matches the election");
  return PayRulePlanSchema.parse({ ...employee, state: "change", reason: requested.reason,
    target: { emplId, effectiveDate: PAY_RULE_EFFECTIVE_DATE, currentPayRule, newPayRule } });
}
