import { VerifyProcessEidRow } from "../../../models/workflows/process-eid-row/verify-row.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const verifyRowTask = defineTask(VerifyProcessEidRow, {
  sessions: [],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    if (input.conflictRows.length) return ctx.fail("PROCESS_EID_ROSTER_CONFLICT", "The roster repeats this transaction");
    ctx.recordData(Object.entries(input).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return input;
  },
});
