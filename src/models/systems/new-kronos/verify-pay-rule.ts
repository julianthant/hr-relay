import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { payRuleReadContract } from "./match-pay-rule.js";

export const NewKronosVerifyPayRule = defineTaskContract({
  ...payRuleReadContract,
  id: taskId("new-kronos/verify-pay-rule"), title: "Verify the saved pay rule",
  scenarios: ["kronos-pay-rule/transaction", "kronos-pay-rule/uncertain"],
});
