import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { runHireOperation } from "../hire-task-error.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { UcpathStageHire } from "../../../../models/systems/ucpath/stage-hire.js";

export const stageHireTask = defineTask(ucpathDriver, UcpathStageHire, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  run: ({ input, ctx }) => runHireOperation(ctx, async () => {
    const { previewOnly, ...target } = input;
    if (target.mode === "rehire" && previewOnly !== true) {
      return ctx.fail("UCPATH_CONCURRENT_HIRE_UNVERIFIED", ERROR_CATALOG.UCPATH_CONCURRENT_HIRE_UNVERIFIED.text);
    }
    const output = UcpathStageHire.output.parse(await ctx.driver.stageHire(target, ctx.captureScreenshot));
    ctx.recordData([{ direction: "read", field: "observedName", value: output.observedName },
      { direction: "read", field: "stagedPageState", value: output.stagedPageState },
      { direction: "read", field: "transactionIdDisplay", value: output.transactionIdDisplay },
      { direction: "read", field: "template", value: output.template }, { direction: "read", field: "reason", value: output.reason }]);
    return output;
  }),
});
