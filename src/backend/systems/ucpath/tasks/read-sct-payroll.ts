import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { ReadSctPayroll } from "../../../../models/systems/ucpath/read-sct-payroll.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readSctPayrollTask = defineTask(ucpathDriver, ReadSctPayroll, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const payroll = await ctx.driver.readSalaryCostTransferPayroll(input).catch((cause: unknown) => {
      if (ctx.signal.aborted) throw cause;
      return ctx.fail("unexpected-page-state", "Could not verify the employment record, dates and exact payroll membership. A verified preview requires stable payroll member IDs.", { cause });
    });
    ctx.recordData(evidenceLeaves(payroll).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return payroll;
  },
});
