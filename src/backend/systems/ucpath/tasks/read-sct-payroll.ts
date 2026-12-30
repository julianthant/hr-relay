import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { ReadSctPayroll } from "../../../../models/systems/ucpath/read-sct-payroll.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readSctPayrollTask = defineTask(ucpathDriver, ReadSctPayroll, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const payroll = await ctx.driver.readSalaryCostTransferPayroll(input).catch((privateCause: unknown) => {
      ctx.signal.throwIfAborted();
      return ctx.fail("unexpected-page-state", "Payroll lookup failed. Check the employment record and dates. A verified preview requires stable payroll member IDs.", { privateCause });
    });
    ctx.recordData(evidenceLeaves(payroll).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return payroll;
  },
});
