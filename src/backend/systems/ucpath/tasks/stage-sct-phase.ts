import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { sctSelectionOf, sctTargetDigest } from "../../../../rules/salary-cost-transfer/plan.js";
import { StageSctPhase } from "../../../../models/systems/ucpath/stage-sct-phase.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const stageSctPhaseTask = defineTask(ucpathDriver, StageSctPhase, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    if (input.expectedName !== sctSelectionOf(input.target).expectedName) return ctx.fail("subject-mismatch", "The employee changed before staging.");
    const staged = await ctx.driver.stageSalaryCostTransfer(input.target);
    if (staged.phase !== input.target.phase || staged.targetDigest !== sctTargetDigest(input.target)) {
      return ctx.fail("staged-value-mismatch", "The staged transfer differs from the reviewed payroll or draft.");
    }
    await ctx.captureScreenshot();
    ctx.recordData(evidenceLeaves(staged).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return staged;
  },
});
