import { UcpathReadCompensationEligibility } from "../../../../models/systems/ucpath/read-compensation-eligibility.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { evidenceLeaves } from "../../../../models/trust/evidence-classification.js";
import { evaluateCompensationHistory } from "../../../../rules/comp-update/eligibility.js";
import { pacificCalendarDay } from "../../../../rules/time/separation-calendar.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";

export const readCompensationEligibilityTask = defineTask(ucpathDriver, UcpathReadCompensationEligibility, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    let result;
    try {
      ctx.signal.throwIfAborted();
      const read = await ctx.driver.readCompensationSource(input, ctx.captureScreenshot);
      ctx.signal.throwIfAborted();
      result = read.state === "no-active-job" ? { state: "ineligible" as const, reason: "no-active-job" as const }
        : read.job.emplId === input.emplId ? evaluateCompensationHistory(read.job, read.history, pacificCalendarDay(read.observedAt)) : undefined;
    } catch (cause) {
      if (ctx.signal.aborted) throw cause;
      return ctx.fail("unexpected-page-state", ERROR_CATALOG.UNEXPECTED_PAGE_STATE.text, { cause });
    }
    if (result === undefined) return ctx.fail("INCONSISTENT_INPUTS", ERROR_CATALOG.INCONSISTENT_INPUTS.text);
    ctx.recordData(evidenceLeaves(result).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
    return result;
  },
});
