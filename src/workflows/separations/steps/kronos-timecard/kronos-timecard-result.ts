import { z } from "zod";
import {
  ReadSeparationTimecardOutputSchema,
} from "../../../../models/systems/new-kronos/read-separation-timecard.js";
import { SearchEmployeeOutputSchema } from "../../../../models/systems/new-kronos/search-employee.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { TimecardDateSchema } from "../../../../rules/kronos/separation-timecard.js";
import {
  classifyNameSimilarity,
  NameSimilarityTierSchema,
} from "../../../../rules/matching/name-match.js";
import type { SeparationsKronosTimecardInput } from "./kronos-timecard-input.js";

export const SeparationsKronosTimecardResultSchema = z.strictObject({
  subject: z.strictObject({
    expectedEid: EidSchema,
    observedEmployeeId: z.string().min(1),
    expectedName: z.string().min(1),
    observedDisplayName: z.string().min(1),
    nameSimilarity: NameSimilarityTierSchema,
  }),
  window: z.strictObject({
    requestedStart: TimecardDateSchema,
    requestedEnd: TimecardDateSchema,
    observedStart: TimecardDateSchema,
    observedEnd: TimecardDateSchema,
    observedLabel: z.string().min(1),
    daysCovered: z.number().int().positive(),
  }),
  timecard: z.strictObject({
    lastPunchDate: TimecardDateSchema.nullable(),
    punchDates: z.array(TimecardDateSchema),
    sickDates: z.array(TimecardDateSchema),
    holidayDates: z.array(TimecardDateSchema),
    payCodeDays:
      ReadSeparationTimecardOutputSchema.shape.grid.shape.payCodeDays,
    unclassifiedPayCodes: z.array(z.string().min(1)),
  }),
  derived: z.strictObject({
    lastPunchDate: TimecardDateSchema.nullable(),
    latestLeaveDate: TimecardDateSchema.nullable(),
    separationDateCandidate: TimecardDateSchema.nullable(),
    hasPunches: z.boolean(),
  }),
  search: z.strictObject({
    totalCount: SearchEmployeeOutputSchema.shape.totalCount,
    candidates: SearchEmployeeOutputSchema.shape.candidates,
    panelContext: SearchEmployeeOutputSchema.shape.panelContext,
  }),
});

type Result = z.infer<typeof SeparationsKronosTimecardResultSchema>;
type TimecardOutput = z.infer<typeof ReadSeparationTimecardOutputSchema>;
type SearchOutput = z.infer<typeof SearchEmployeeOutputSchema>;
type KronosInput = z.infer<typeof SeparationsKronosTimecardInput>;

function latestDate(dates: readonly string[]): string | null {
  const ordered = [...dates].sort((left, right) => {
    const [lm = "", ld = "", ly = ""] = left.split("/");
    const [rm = "", rd = "", ry = ""] = right.split("/");
    return `${ly}${lm}${ld}`.localeCompare(`${ry}${rm}${rd}`);
  });
  return ordered.at(-1) ?? null;
}

function subjectSection(input: KronosInput, subject: TimecardOutput["subject"]): Result["subject"] {
  return {
    expectedEid: input.emplId,
    observedEmployeeId: subject.observedEmployeeId,
    expectedName: input.expectedName,
    observedDisplayName: subject.observedDisplayName,
    nameSimilarity: classifyNameSimilarity(
      input.expectedName,
      subject.observedDisplayName,
    ),
  };
}

function windowSection(range: TimecardOutput["range"], grid: TimecardOutput["grid"]): Result["window"] {
  return {
    requestedStart: range.requestedStart,
    requestedEnd: range.requestedEnd,
    observedStart: range.observedStart,
    observedEnd: range.observedEnd,
    observedLabel: range.observedLabel,
    daysCovered: grid.daysCovered,
  };
}

function timecardSection(grid: TimecardOutput["grid"]): Result["timecard"] {
  return {
    lastPunchDate: grid.lastPunchDate,
    punchDates: grid.punchDates,
    sickDates: grid.sickDates,
    holidayDates: grid.holidayDates,
    payCodeDays: grid.payCodeDays,
    unclassifiedPayCodes: grid.unclassifiedPayCodes,
  };
}

function derivedSection(grid: TimecardOutput["grid"]): Result["derived"] {
  const latestLeaveDate = latestDate([
    ...grid.sickDates,
    ...grid.holidayDates,
  ]);
  const candidates = [grid.lastPunchDate, latestLeaveDate].filter(
    (value): value is string => value !== null,
  );
  return {
    lastPunchDate: grid.lastPunchDate,
    latestLeaveDate,
    separationDateCandidate: latestDate(candidates),
    hasPunches: grid.punchDates.length > 0,
  };
}

function searchSection(search: SearchOutput): Result["search"] {
  return {
    totalCount: search.totalCount,
    candidates: search.candidates,
    panelContext: search.panelContext,
  };
}

export function buildKronosTimecardResult(input: KronosInput, outputs: { timecard: TimecardOutput; search: SearchOutput }): Result {
  const { subject, range, grid } = outputs.timecard;
  return {
    subject: subjectSection(input, subject),
    window: windowSection(range, grid),
    timecard: timecardSection(grid),
    derived: derivedSection(grid),
    search: searchSection(outputs.search),
  };
}
