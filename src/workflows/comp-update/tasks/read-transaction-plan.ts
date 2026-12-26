import { ReadCompensationTransactionPlan } from "../../../models/workflows/comp-update/read-transaction-plan.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { evidenceLeaves } from "../../../models/trust/evidence-classification.js";
import { compensationComment } from "../../../rules/comp-update/eligibility.js";
import { hasCurrentPacificMonthClockIn } from "../../../rules/comp-update/timecard.js";
import { requireEpoch } from "../../../rules/time/separation-calendar.js";
import { defineTask } from "../../../workflow-kit/task.js";

function outsideWindow(date: string | null, start: string, end: string) {
  if (date === null) return false;
  const day = requireEpoch(date, "timecard evidence");
  return day < requireEpoch(start, "effective date") || day > requireEpoch(end, "through date");
}

export const readCompensationTransactionPlanTask = defineTask(ReadCompensationTransactionPlan, { sessions: [], async run({ input, ctx }) {
  ctx.signal.throwIfAborted();
  const { eligibility: job, history } = input;
  if (job.emplId !== history.emplId || job.expectedName !== history.expectedName
    || history.rangeStart !== job.effectiveDate || history.rangeEnd !== job.throughDate || !history.complete
    || outsideWindow(history.lastDateWorked, job.effectiveDate, job.throughDate)
    || outsideWindow(history.lastClockInDate, job.effectiveDate, job.throughDate))
    return ctx.fail("INCONSISTENT_INPUTS", ERROR_CATALOG.INCONSISTENT_INPUTS.text);
  const review = { effectiveDate: job.effectiveDate, throughDate: job.throughDate, lastDateWorked: history.lastDateWorked, lastClockInDate: history.lastClockInDate };
  const result = history.lastDateWorked === null ? { ...review, state: "needs-review" as const, reason: "no-worked-hours" as const }
    : !hasCurrentPacificMonthClockIn(history.lastClockInDate, job.throughDate) ? { ...review, state: "needs-review" as const, reason: "no-current-month-clock-in" as const }
    : { state: "ready" as const, target: { emplId: job.emplId, expectedName: job.expectedName, emplRecord: job.emplRecord, positionNumber: job.positionNumber,
    effectiveDate: job.effectiveDate, oldRate: 18 as const, newRate: 18.25 as const, action: "PAY" as const, actionReason: "EQU" as const, comments: compensationComment(job.effectiveDate) } };
  ctx.recordData(evidenceLeaves(result).map(({ path, value }) => ({ direction: "read" as const, field: path, value })));
  return result;
} });
