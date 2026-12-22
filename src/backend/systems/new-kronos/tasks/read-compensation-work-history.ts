import { NewKronosReadCompensationWorkHistory } from "../../../../models/systems/new-kronos/read-compensation-work-history.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { newKronosDriver } from "../driver-declaration.js";

export const readCompensationWorkHistoryTask = defineTask(newKronosDriver, NewKronosReadCompensationWorkHistory, {
  sessions: [{ system: "new-kronos", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    const read = await ctx.driver.readCompensationWorkHistory(input, ctx.captureScreenshot);
    ctx.signal.throwIfAborted();
    if (read.emplId !== input.emplId || read.expectedName !== input.expectedName
      || read.rangeStart !== input.rangeStart || read.rangeEnd !== input.rangeEnd || !read.complete)
      return ctx.fail("subject-mismatch", ERROR_CATALOG.SUBJECT_MISMATCH.text);
    ctx.recordData(evidenceLeaves(read).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return read;
  },
});
