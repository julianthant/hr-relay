import { z } from "zod";
import { SeparationDateSchema } from "../time/separation-calendar.js";
import { SeparationDateSourceSchema } from "./separation-comments.js";

export const SeparationDeterminingLeaveSchema = z.enum(["sick", "holiday"]);

export const RECONCILED_DATE_REFUSAL_CODES = [
  "no-punch-in-window",
  "leave-date-outside-window",
  "separation-date-in-future",
] as const;
const ReconciledDateRefusalCodeSchema = z.enum(RECONCILED_DATE_REFUSAL_CODES);

export const ReconciledSeparationDatesSchema = z.strictObject({
  lastDayWorked: SeparationDateSchema,
  separationDate: SeparationDateSchema,
  terminationEffectiveDate: SeparationDateSchema,
  kualiLastDayWorked: SeparationDateSchema,
  kualiSeparationDate: SeparationDateSchema,
  lastDayWorkedChanged: z.boolean(),
  separationDateChanged: z.boolean(),
  latestSickDate: SeparationDateSchema.nullable(),
  firstHolidayDate: SeparationDateSchema.nullable(),
  latestHolidayDate: SeparationDateSchema.nullable(),
  separationDeterminingLeave: SeparationDeterminingLeaveSchema.nullable(),
  unclassifiedPayCodes: z.array(z.string().min(1)),
  terminationComments: z.string().min(1),
  dateChangeComments: z.string(),
  source: SeparationDateSourceSchema,
});
export type ReconciledSeparationDates = z.infer<typeof ReconciledSeparationDatesSchema>;

export const ReconciledDatesResolutionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("reconciled"), dates: ReconciledSeparationDatesSchema }),
  z.strictObject({
    state: z.literal("refused"),
    code: ReconciledDateRefusalCodeSchema,
    reason: z.string().min(1),
  }),
]);
export type ReconciledDatesResolution = z.infer<typeof ReconciledDatesResolutionSchema>;
