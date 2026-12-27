import { NewKronosReadPayRuleHistory } from "../../../../models/systems/new-kronos/read-pay-rule-history.js";
import { payRuleHistoryDigest, payRuleVerdict } from "../../../../rules/kronos/pay-rule-verdict.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const readPayRuleHistoryTask = defineTask(newKronosDriver, NewKronosReadPayRuleHistory, {
  sessions: [{ system: "new-kronos", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const read = await ctx.driver.readPayRules(input);
    if (read.emplId !== input.emplId) return ctx.fail("subject-mismatch", "The People editor shows a different employee.");
    const historyDigest = payRuleHistoryDigest(input, read.rows);
    ctx.recordData({ direction: "read", field: "historyDigest", value: historyDigest });
    const verdict = payRuleVerdict({ ...input, historyDigest }, read);
    if (verdict.state === "unknown") return ctx.fail("unexpected-page-state", verdict.reason);
    if (verdict.state === "ambiguous") return ctx.fail("unexpected-page-state", "Multiple pay rules share the effective date in People.");
    const existing = verdict.state === "present" ? verdict.proof : null;
    ctx.recordData({ direction: "read", field: "existing", value: existing });
    return { historyDigest, existing };
  },
});
