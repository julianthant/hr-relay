import { assertSctProofTarget } from "../../../../rules/salary-cost-transfer/plan.js";
import { MatchSctPhase } from "../../../../models/systems/ucpath/match-sct-phase.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const matchSctPhaseTask = defineTask(ucpathDriver, MatchSctPhase, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const verdict = await ctx.driver.probeSalaryCostTransfer(input.target).catch((privateCause: unknown) => {
      ctx.signal.throwIfAborted();
      return ctx.fail("unexpected-page-state", "Transfer lookup failed. UCPath could not verify the saved action.", { privateCause });
    });
    if (verdict.state === "present") assertSctProofTarget(input.target, verdict.proof);
    ctx.recordData({ direction: "read", field: "state", value: verdict.state });
    return verdict;
  },
});
