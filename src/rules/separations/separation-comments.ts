import { z } from "zod";
import { isLaterSeparationDate } from "../time/separation-calendar.js";

export const SeparationDateSourceSchema = z.enum(["kronos-timesheet", "operator"]);
type SeparationDateSource = z.infer<typeof SeparationDateSourceSchema>;

export function buildTerminationComments(input: Readonly<{
  terminationEffectiveDate: string;
  lastDayWorked: string;
  documentNumber: string;
  latestSickDate: string | null;
  firstHolidayDate: string | null;
  latestHolidayDate: string | null;
}>): string {
  const sickClause = input.latestSickDate === null
    ? ""
    : ` Sick Leave on ${input.latestSickDate}.`;
  const holidayClause = input.firstHolidayDate === null || input.latestHolidayDate === null
    ? ""
    : input.firstHolidayDate === input.latestHolidayDate
      ? ` Holiday Pay on ${input.firstHolidayDate}.`
      : ` Holiday Pay from ${input.firstHolidayDate} to ${input.latestHolidayDate}.`;
  const leaveClause = input.latestSickDate !== null && input.latestHolidayDate !== null
    ? (isLaterSeparationDate(input.latestHolidayDate, input.latestSickDate) ? holidayClause : sickClause)
    : (sickClause.length > 0 ? sickClause : holidayClause);
  return `Termination eff ${input.terminationEffectiveDate}. `
    + `Last Day Worked ${input.lastDayWorked}.${leaveClause} `
    + `Kuali form #${input.documentNumber}.`;
}

export function joinSeparationComments(...parts: readonly string[]): string {
  return parts.map((part) => part.trim()).filter((part) => part.length > 0).join("\n");
}


const DATE_SOURCE_WORDING: Readonly<Record<SeparationDateSource, string>> = {
  "kronos-timesheet": "per Kronos timesheet",
  operator: "per operator entry at run start",
};

export function buildDateChangeComments(input: Readonly<{
  kualiLastDayWorked: string;
  lastDayWorked: string;
  kualiSeparationDate: string;
  separationDate: string;
  initials: string;
  source: SeparationDateSource;
}>): string {
  const wording = DATE_SOURCE_WORDING[input.source];
  return joinSeparationComments(
    input.kualiLastDayWorked === input.lastDayWorked
      ? ""
      : `Updated Last Day Worked from ${input.kualiLastDayWorked} to ${input.lastDayWorked} `
        + `${wording}. -${input.initials}`,
    input.kualiSeparationDate === input.separationDate
      ? ""
      : `Updated Separation Date from ${input.kualiSeparationDate} to ${input.separationDate} `
        + `${wording}. -${input.initials}`,
  );
}

export function buildFinalizationComments(input: Readonly<{
  existingComments: string;
  dateChangeComments: string;
  documentNumber: string;
  transactionNumber: string;
  initials: string;
  asOfDate: string;
}>): string {
  return joinSeparationComments(
    input.existingComments,
    input.dateChangeComments,
    `Termination filed on UCPath as ${input.transactionNumber}. `
      + `Re Kuali Form #${input.documentNumber}. -${input.initials} ${input.asOfDate}`,
  );
}
