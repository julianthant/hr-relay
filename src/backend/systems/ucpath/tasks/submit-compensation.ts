import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { UcpathSubmitCompensation } from "../../../../models/systems/ucpath/submit-compensation.js";
import { compensationVerdict } from "../../../../rules/comp-update/transaction.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const submitCompensationTask = defineTask(ucpathDriver, UcpathSubmitCompensation, {
  sessions: [{ system: "ucpath", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    await ctx.driver.submitCompensation(input, ctx.mutation);
    const verdict = compensationVerdict(input, await ctx.driver.readCompensationReceipt(input), true);
    if (verdict.state !== "present") throw new Error("Compensation Save and Submit has no exact receipt; reconcile in UCPath before retrying");
    const output = { receipt: verdict.proof };
    ctx.recordData(evidenceLeaves(output).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return output;
  },
});
