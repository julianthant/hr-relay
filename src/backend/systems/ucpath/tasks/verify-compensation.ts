import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { UcpathVerifyCompensation } from "../../../../models/systems/ucpath/verify-compensation.js";
import { compensationVerdict } from "../../../../rules/comp-update/transaction.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const verifyCompensationTask = defineTask(ucpathDriver, UcpathVerifyCompensation, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    const read = await ctx.driver.readCompensationReceipt(input);
    ctx.signal.throwIfAborted();
    const verdict = compensationVerdict(input, read, true);
    ctx.recordData(evidenceLeaves(verdict).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return verdict;
  },
});
