import { defineTask } from "../../../workflow-kit/task.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ReadI9CheckReferenceConflicts } from "../../../models/workflows/i9-check-start/read-reference-conflicts.js";
import { resolveI9WorksheetRows } from "../../../rules/i9-check/batch.js";

export const readI9CheckReferenceConflictsTask = defineTask(ReadI9CheckReferenceConflicts, {
  sessions: [], async run({ input: { reference }, ctx }) {
    let needsChoice;
    try { needsChoice = reference !== undefined && resolveI9WorksheetRows(reference).some(({ resolution }) => resolution.state === "ambiguous"); }
    catch (cause) { return ctx.fail("I9_CHECK_DATA_INVALID", ERROR_CATALOG.I9_CHECK_DATA_INVALID.text, { cause }); }
    ctx.recordData([{ direction: "read", field: "needsChoice", value: needsChoice }]);
    return { needsChoice };
  },
});
