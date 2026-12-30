import { NewKronosVerifyPayRule } from "../../../../models/systems/new-kronos/verify-pay-rule.js";
import { payRuleVerdict } from "../../../../rules/kronos/pay-rule-verdict.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const verifyPayRuleTask = defineTask(newKronosDriver, NewKronosVerifyPayRule, {
  sessions: [{ system: "new-kronos", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const verified = await ctx.driver.readPayRules(input);
    const result = payRuleVerdict(input, verified);
    ctx.recordData({ direction: "read", field: "state", value: result.state });
    return result;
  },
});
