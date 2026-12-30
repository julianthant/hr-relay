import { NewKronosStagePayRule } from "../../../../models/systems/new-kronos/stage-pay-rule.js";
import { PAY_RULE_STAGED } from "../../../../models/ui/new-kronos-pay-rule.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const stagePayRuleTask = defineTask(newKronosDriver, NewKronosStagePayRule, {
  sessions: [{ system: "new-kronos", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const staged = await ctx.driver.stagePayRule(input);
    if (staged.emplId !== input.emplId) return ctx.fail("subject-mismatch", "The People editor shows a different employee.");
    if (canonicalJsonStringify(staged) !== canonicalJsonStringify(input)) {
      return ctx.fail("staged-value-mismatch", "Review the rule and effective date. The staged change differs from the election.");
    }
    await ctx.captureScreenshot();
    ctx.recordData({ direction: "write", field: "staged", value: staged });
    return { staged, stagedPageState: PAY_RULE_STAGED };
  },
});
