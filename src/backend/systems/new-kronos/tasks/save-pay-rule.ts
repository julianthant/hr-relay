import { NewKronosSavePayRule } from "../../../../models/systems/new-kronos/save-pay-rule.js";
import { payRuleVerdict } from "../../../../rules/kronos/pay-rule-verdict.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const savePayRuleTask = defineTask(newKronosDriver, NewKronosSavePayRule, {
  sessions: [{ system: "new-kronos", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    await ctx.driver.savePayRule(input, ctx.mutation);
    const verdict = payRuleVerdict(input, await ctx.driver.readPayRules(input));
    if (verdict.state !== "present") {
      return ctx.fail("unexpected-page-state", "Save was attempted. Check the pay rule in People before resolving this write.");
    }
    ctx.recordData({ direction: "read", field: "receipt", value: verdict.proof });
    return { receipt: verdict.proof };
  },
});
