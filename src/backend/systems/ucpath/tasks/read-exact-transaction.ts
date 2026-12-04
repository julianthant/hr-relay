import { UcpathReadExactTransaction } from "../../../../models/systems/ucpath/read-exact-transaction.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readExactTransactionTask = defineTask(ucpathDriver, UcpathReadExactTransaction, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const result = await ctx.driver.readExactTransaction(input);
    if (result.state === "unreadable") {
      const message = `UCPath could not verify the exact transaction: ${result.reason}`;
      ctx.log.warn(message);
      return ctx.fail("unexpected-page-state", message, { subject: input.emplId });
    }
    ctx.recordData({ direction: "read", field: "state", value: result.state });
    if (result.state !== "transaction-not-found") {
      ctx.recordData([
        { direction: "read", field: "status", value: result.status },
        { direction: "read", field: "savedDate", value: result.savedDate },
      ]);
    }
    return result;
  },
});
