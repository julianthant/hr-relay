import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ReadOnbaseImportResult } from "../../../models/workflows/onbase-import/read-result.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readOnbaseImportResultTask = defineTask(ReadOnbaseImportResult, {
  sessions: [],
  async run({ input: { approvedCount, approval, members }, ctx }) {
    if (members.length !== approvedCount || new Set(members.map(member => member.runId)).size !== approvedCount) {
      throw new TaskError(ReadOnbaseImportResult.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    }
    ctx.recordData([{ direction: "read", field: "approval", value: approval }, { direction: "read", field: "members", value: members }]);
    return { approval, members };
  },
});
