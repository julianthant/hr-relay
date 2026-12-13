import { addSeparationDays, isLaterSeparationDate, requireEpoch, SeparationDateSchema } from "../time/separation-calendar.js";

import type { SeparationPlan, TimecardWindow } from "./separation-plan.js";
import { buildDateChangeComments, buildTerminationComments } from "./separation-comments.js";

export { computeTimecardWindow, planSeparationDates, SEPARATION_PLAN_REFUSAL_CODES, SeparationPlanSchema, TimecardWindowSchema, type SeparationPlan } from "./separation-plan.js";
export { buildDateChangeComments, buildTerminationComments, buildFinalizationComments, joinSeparationComments, SeparationDateSourceSchema } from "./separation-comments.js";

import { ReconciledDatesResolutionSchema, ReconciledSeparationDatesSchema, type ReconciledDatesResolution, type ReconciledSeparationDates } from "./separation-reconciliation.js";
export { RECONCILED_DATE_REFUSAL_CODES, ReconciledSeparationDatesSchema, SeparationDeterminingLeaveSchema } from "./separation-reconciliation.js";

export function computeSeparationDate(
  lastDayWorked: string,
  sickDates: readonly string[],
  holidayDates: readonly string[],
): string {
  let latest = lastDayWorked;
  for (const candidate of [...sickDates, ...holidayDates]) {
    if (isLaterSeparationDate(candidate, latest)) latest = candidate;
  }
  return latest;
}

function checkAssertedDates(lastDayWorked: string, separationDate: string, plan: SeparationPlan) {
  if (isLaterSeparationDate(lastDayWorked, separationDate)) {
    throw new Error(
      `asserted separation date ${separationDate} precedes the asserted last day worked ${lastDayWorked}; `
      + "a separation cannot take effect before the last day worked",
    );
  }
  if (isLaterSeparationDate(separationDate, plan.asOfDate)) {
    throw new Error(
      `asserted separation date ${separationDate} is after ${plan.asOfDate}, the day this run planned the separation; `
      + "the employee is not yet separated, so there is no termination to file",
    );
  }
}

export function assertSeparationDates(input: Readonly<{
  plan: SeparationPlan;
  timekeeperInitials: string;
  lastDayWorked: string;
  separationDate: string;
}>): ReconciledSeparationDates {
  const lastDayWorked = SeparationDateSchema.parse(input.lastDayWorked);
  const separationDate = SeparationDateSchema.parse(input.separationDate);
  checkAssertedDates(lastDayWorked, separationDate, input.plan);
  const terminationEffectiveDate = addSeparationDays(separationDate, 1);
  const initials = input.timekeeperInitials;
  return ReconciledSeparationDatesSchema.parse({
    lastDayWorked,
    separationDate,
    terminationEffectiveDate,
    kualiLastDayWorked: input.plan.kualiLastDayWorked,
    kualiSeparationDate: input.plan.kualiSeparationDate,
    lastDayWorkedChanged: input.plan.kualiLastDayWorked !== lastDayWorked,
    separationDateChanged: input.plan.kualiSeparationDate !== separationDate,
    latestSickDate: null,
    firstHolidayDate: null,
    latestHolidayDate: null,
    separationDeterminingLeave: null,
    unclassifiedPayCodes: [],
    terminationComments: buildTerminationComments({
      terminationEffectiveDate,
      lastDayWorked,
      documentNumber: input.plan.documentNumber,
      latestSickDate: null,
      firstHolidayDate: null,
      latestHolidayDate: null,
    }),
    dateChangeComments: buildDateChangeComments({
      kualiLastDayWorked: input.plan.kualiLastDayWorked,
      lastDayWorked,
      kualiSeparationDate: input.plan.kualiSeparationDate,
      separationDate,
      initials,
      source: "operator",
    }),
    source: "operator",
  });
}

type TimecardInput = Parameters<typeof reconcileSeparationDates>[0];

function checkLeaveWindow(input: TimecardInput): ReconciledDatesResolution | undefined {
  for (const [label, dates] of [
    ["sick", input.sickDates],
    ["holiday", input.holidayDates],
  ] as const) {
    for (const date of dates) {
      if (isLaterSeparationDate(date, input.observedWindow.end)
        || isLaterSeparationDate(input.observedWindow.start, date)) {
        return ReconciledDatesResolutionSchema.parse({
          state: "refused",
          code: "leave-date-outside-window",
          reason: `the New Kronos timecard reported a ${label} day of ${date}, which is outside the `
            + `${input.observedWindow.start} – ${input.observedWindow.end} window it was proved to be `
            + "showing. A leave day the grid could not have rendered is a year-stamp defect (S41), and it "
            + "would move a real termination's effective date.",
        });
      }
    }
  }
  return undefined;
}

export function reconcileSeparationDates(input: Readonly<{
  plan: SeparationPlan;
  timekeeperInitials: string;
  lastPunchDate: string | null;
  sickDates: readonly string[];
  holidayDates: readonly string[];
  unclassifiedPayCodes: readonly string[];
  observedWindow: TimecardWindow;
}>): ReconciledDatesResolution {
  if (input.lastPunchDate === null) {
    return ReconciledDatesResolutionSchema.parse({
      state: "refused",
      code: "no-punch-in-window",
      reason: `Kuali document ${input.plan.documentNumber}: the New Kronos timecard was read over `
        + `${input.observedWindow.start} – ${input.observedWindow.end} and carried no punch, so this run `
        + `established no last day worked. Legacy would file the Kuali-carried ${input.plan.kualiLastDayWorked} `
        + "and write a \"per Kronos timesheet\" comment citing a card that showed nothing (S34/S36); §4b's "
        + "answer is that no path through this workflow files a termination on a date nobody read.",
    });
  }
  const refusal = checkLeaveWindow(input);
  if (refusal !== undefined) return refusal;
  const lastDayWorked = input.lastPunchDate;
  const sorted = (dates: readonly string[]): readonly string[] =>
    [...dates].sort((left, right) => requireEpoch(left, "leave date") - requireEpoch(right, "leave date"));
  const sickDates = sorted(input.sickDates);
  const holidayDates = sorted(input.holidayDates);
  const latestSickDate = sickDates.at(-1) ?? null;
  const firstHolidayDate = holidayDates.at(0) ?? null;
  const latestHolidayDate = holidayDates.at(-1) ?? null;

  const separationDate = computeSeparationDate(lastDayWorked, sickDates, holidayDates);
  if (isLaterSeparationDate(separationDate, input.plan.asOfDate)) {
    return ReconciledDatesResolutionSchema.parse({
      state: "refused",
      code: "separation-date-in-future",
      reason: `reconciled separation date ${separationDate} is after ${input.plan.asOfDate}, the day this run planned the separation; `
        + "the employee is not yet separated, so there is no termination to file",
    });
  }
  return reconcileLeave(input, lastDayWorked, separationDate, { latestSickDate, firstHolidayDate, latestHolidayDate });
}

function reconcileLeave(
  input: TimecardInput, lastDayWorked: string, separationDate: string,
  leave: Pick<ReconciledSeparationDates, "latestSickDate" | "firstHolidayDate" | "latestHolidayDate">,
): ReconciledDatesResolution {
  const { latestSickDate, firstHolidayDate, latestHolidayDate } = leave;
  const terminationEffectiveDate = addSeparationDays(separationDate, 1);
  const initials = input.timekeeperInitials;
  const dateChangeComments = buildDateChangeComments({
    kualiLastDayWorked: input.plan.kualiLastDayWorked,
    lastDayWorked,
    kualiSeparationDate: input.plan.kualiSeparationDate,
    separationDate,
    initials,
    source: "kronos-timesheet",
  });

  const separationDeterminingLeave = separationDate === lastDayWorked
    ? null
    : latestSickDate !== null && separationDate === latestSickDate
      ? "sick"
      : "holiday";

  return ReconciledDatesResolutionSchema.parse({
    state: "reconciled",
    dates: {
      lastDayWorked,
      separationDate,
      terminationEffectiveDate,
      kualiLastDayWorked: input.plan.kualiLastDayWorked,
      kualiSeparationDate: input.plan.kualiSeparationDate,
      lastDayWorkedChanged: input.plan.kualiLastDayWorked !== lastDayWorked,
      separationDateChanged: input.plan.kualiSeparationDate !== separationDate,
      latestSickDate,
      firstHolidayDate,
      latestHolidayDate,
      separationDeterminingLeave,
      unclassifiedPayCodes: [...input.unclassifiedPayCodes],
      terminationComments: buildTerminationComments({
        terminationEffectiveDate,
        lastDayWorked,
        documentNumber: input.plan.documentNumber,
        latestSickDate,
        firstHolidayDate,
        latestHolidayDate,
      }),
      dateChangeComments,
      source: "kronos-timesheet",
    },
  });
}
