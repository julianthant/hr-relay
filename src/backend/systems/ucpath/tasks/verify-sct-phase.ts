import { assertSctProofTarget } from "../../../../rules/salary-cost-transfer/plan.js";
import { VerifySctPhase } from "../../../../models/systems/ucpath/verify-sct-phase.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const verifySctPhaseTask = defineTask(ucpathDriver, VerifySctPhase, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const verdict = await ctx.driver.probeSalaryCostTransfer(input.target);
    if (verdict.state === "present") assertSctProofTarget(input.target, verdict.proof);
    ctx.recordData({ direction: "read", field: "state", value: verdict.state });
    return verdict;
  },
});
