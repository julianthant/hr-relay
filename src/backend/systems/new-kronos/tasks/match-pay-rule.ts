import { NewKronosMatchPayRule } from "../../../../models/systems/new-kronos/match-pay-rule.js";
import { payRuleVerdict } from "../../../../rules/kronos/pay-rule-verdict.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const matchPayRuleTask = defineTask(newKronosDriver, NewKronosMatchPayRule, {
  sessions: [{ system: "new-kronos", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const { reuse, ...target } = input;
    const verdict = payRuleVerdict(target, await ctx.driver.readPayRules(target), reuse);
    ctx.recordData({ direction: "read", field: "state", value: verdict.state });
    return verdict;
  },
});
