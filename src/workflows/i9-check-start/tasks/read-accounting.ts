import { defineTask } from "../../../workflow-kit/task.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ReadI9CheckAccounting } from "../../../models/workflows/i9-check-start/read-accounting.js";
import { i9CheckPersonAccounting } from "../../../rules/i9-check/batch.js";

export const readI9CheckAccountingTask = defineTask(ReadI9CheckAccounting, {
  sessions: [], async run({ input, ctx }) {
    let output;
    try { output = i9CheckPersonAccounting(input); }
    catch (cause) { return ctx.fail("I9_CHECK_DATA_INVALID", ERROR_CATALOG.I9_CHECK_DATA_INVALID.text, { cause }); }
    ctx.recordData(Object.entries(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return output;
  },
});
