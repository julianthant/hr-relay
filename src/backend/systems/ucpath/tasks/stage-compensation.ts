import { UcpathStageCompensation } from "../../../../models/systems/ucpath/stage-compensation.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { compensationProofMatchesTarget } from "../../../../rules/comp-update/transaction.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const stageCompensationTask = defineTask(ucpathDriver, UcpathStageCompensation, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    const staged = await ctx.driver.stageCompensation(input, ctx.captureScreenshot);
    ctx.signal.throwIfAborted();
    if (!compensationProofMatchesTarget(input, staged.target)) return ctx.fail("staged-value-mismatch", ERROR_CATALOG.STAGED_VALUE_MISMATCH.text);
    const output = { staged, stagedPageState: staged.pageStateId };
    ctx.recordData(evidenceLeaves(output).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return output;
  },
});
