import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ReadStandaloneOcrReview } from "../../../models/workflows/standalone-ocr/read-review.js";
import { defineTask } from "../../../workflow-kit/task.js";

export const readStandaloneOcrReview = defineTask(ReadStandaloneOcrReview, {
  sessions: [],
  async run({ input, ctx }) {
    if (input.recordCount === 0)
      return ctx.fail("OCR_NO_REVIEWABLE_RECORDS", ERROR_CATALOG.OCR_NO_REVIEWABLE_RECORDS.text);
    ctx.recordData([{ direction: "read", field: "state", value: "reviewed" }]);
    return { state: "reviewed" as const };
  },
});
