import { ReadTransactionEmployee } from "../../../../models/systems/ucpath/read-transaction-employee.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readTransactionEmployeeTask = defineTask(ucpathDriver, ReadTransactionEmployee, {
  screenshots: "task",
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    try {
      const result = await ctx.driver.readTransactionEmployee(input);
      await ctx.captureScreenshot();
      ctx.signal.throwIfAborted();
      ctx.recordData(Object.entries(result).map(([field, value]) => ({ direction: "read" as const, field, value })));
      return result;
    } catch (cause) {
      ctx.signal.throwIfAborted();
      return ctx.fail("PROCESS_EID_TRANSACTION_UNREADABLE", "The exact UCPath transaction could not be read. No employee ID was assigned.", { cause });
    }
  },
});
