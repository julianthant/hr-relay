import { z } from "zod";
import type { KualiDateField } from "../../models/ui/kuali-separation-document.js";
import { isLaterSeparationDate, laterOf, pacificCalendarDay, SeparationDateSchema, shiftMonths } from "../time/separation-calendar.js";

export const SEPARATION_PLAN_REFUSAL_CODES = [
  "employee-name-absent",
  "last-day-worked-absent",
  "separation-date-absent",
  "separation-date-in-future",
] as const;
const SeparationPlanRefusalCodeSchema = z.enum(SEPARATION_PLAN_REFUSAL_CODES);

export const TimecardWindowSchema = z.strictObject({
  start: SeparationDateSchema,
  end: SeparationDateSchema,
});
export type TimecardWindow = z.infer<typeof TimecardWindowSchema>;

export const SeparationPlanSchema = z.strictObject({
  documentNumber: z.string().min(1),
  employeeName: z.string().min(1),
  kualiLastDayWorked: SeparationDateSchema,
  kualiSeparationDate: SeparationDateSchema,
  asOfDate: SeparationDateSchema,
  timecardWindow: TimecardWindowSchema,
});
export type SeparationPlan = z.infer<typeof SeparationPlanSchema>;

const SeparationPlanResolutionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("planned"), plan: SeparationPlanSchema }),
  z.strictObject({
    state: z.literal("refused"),
    code: SeparationPlanRefusalCodeSchema,
    reason: z.string().min(1),
  }),
]);
type SeparationPlanResolution = z.infer<typeof SeparationPlanResolutionSchema>;

export function computeTimecardWindow(
  lastDayWorked: string,
  separationDate: string,
): TimecardWindow {
  const earlier = isLaterSeparationDate(lastDayWorked, separationDate)
    ? separationDate
    : lastDayWorked;
  const later = laterOf(lastDayWorked, separationDate);
  return TimecardWindowSchema.parse({
    start: shiftMonths(earlier, -1),
    end: shiftMonths(later, 1),
  });
}


function dateFieldValue(field: KualiDateField): string | null {
  return field.state === "present" ? field.raw : null;
}

export function planSeparationDates(input: Readonly<{
  documentNumber: string;
  employeeName: { state: "present"; value: string } | { state: "absent"; reason: string };
  lastDayWorked: KualiDateField;
  separationDate: KualiDateField;
  observedAt: string;
}>): SeparationPlanResolution {
  if (input.employeeName.state === "absent") {
    return SeparationPlanResolutionSchema.parse({
      state: "refused",
      code: "employee-name-absent",
      reason: `Kuali document ${input.documentNumber} carries no employee name `
        + `(${input.employeeName.reason}). The name is what the UCPath candidate search runs on and `
        + "what the identity gate compares, so there is nothing to check an EID against.",
    });
  }
  const lastDayWorked = dateFieldValue(input.lastDayWorked);
  if (lastDayWorked === null) {
    return SeparationPlanResolutionSchema.parse({
      state: "refused",
      code: "last-day-worked-absent",
      reason: `Kuali document ${input.documentNumber} carries no Last Day Worked `
        + `(${input.lastDayWorked.state === "absent" ? input.lastDayWorked.reason : "unreadable"}). `
        + "It is the payload of the UCPath Override Last Date Worked field and the seed of the "
        + "separation date; there is no default arm for it.",
    });
  }
  const separationDate = dateFieldValue(input.separationDate);
  if (separationDate === null) {
    return SeparationPlanResolutionSchema.parse({
      state: "refused",
      code: "separation-date-absent",
      reason: `Kuali document ${input.documentNumber} carries no Separation Date `
        + `(${input.separationDate.state === "absent" ? input.separationDate.reason : "unreadable"}). `
        + "The termination effective date is that date plus one day; nothing here invents it.",
    });
  }
  return planWindow(input, input.employeeName.value, lastDayWorked, separationDate);
}

function planWindow(
  input: Parameters<typeof planSeparationDates>[0], employeeName: string, lastDayWorked: string, separationDate: string,
): SeparationPlanResolution {
  const asOfDate = pacificCalendarDay(input.observedAt);
  for (const [label, value] of [
    ["Last Day Worked", lastDayWorked],
    ["Separation Date", separationDate],
  ] as const) {
    if (isLaterSeparationDate(value, asOfDate)) {
      return SeparationPlanResolutionSchema.parse({
        state: "refused",
        code: "separation-date-in-future",
        reason: `Kuali document ${input.documentNumber} carries a ${label} of ${value}, which is after `
          + `${asOfDate} — the Pacific calendar day this run read the document. The employee is not yet `
          + "eligible for separation (S7).",
      });
    }
  }
  return SeparationPlanResolutionSchema.parse({
    state: "planned",
    plan: {
      documentNumber: input.documentNumber,
      employeeName,
      kualiLastDayWorked: lastDayWorked,
      kualiSeparationDate: separationDate,
      asOfDate,
      timecardWindow: computeTimecardWindow(lastDayWorked, separationDate),
    },
  });
}
