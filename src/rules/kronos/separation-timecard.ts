import { formatTimecardDate } from "../time/timecard-period.js";
import type { TimecardDateRange } from "../time/timecard-period.js";
import { z } from "zod";
import { assertTimecardCoversRange, parseTimecardDate, periodAlignedResolutionRange, startOfDay } from "./timecard-range.js";

export {
  assertTimecardCoversRange, describeTimecardCoverage, enumerateRangeDays, formatRangeBound, parseAppliedRangeLabel,
  parseTimecardDate, periodAlignedResolutionRange, rangesAreSameDays, timecardRangeCoverage,
} from "./timecard-range.js";

export const TimecardGridRowSchema = z.strictObject({
  month: z.number().int().min(1).max(12),
  day: z.number().int().min(1).max(31),
  rawDateCell: z.string(),
  schedule: z.string(),
  punchIn: z.string(),
  punchOut: z.string(),
  transfer: z.string(),
  payCode: z.string(),
  amount: z.string(),
  shift: z.string(),
  daily: z.string(),
  period: z.string(),
  absence: z.string(),
});
export type TimecardGridRow = z.infer<typeof TimecardGridRowSchema>;

export const TimecardDateSchema = z.string().regex(
  /^(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\/\d{4}$/,
  "timecard date must be MM/DD/YYYY",
);

export const TimecardPayCodeDaySchema = z.strictObject({
  date: TimecardDateSchema,
  payCode: z.string().min(1),
  amount: z.string(),
});
export type TimecardPayCodeDay = z.infer<typeof TimecardPayCodeDaySchema>;

export const SeparationTimecardFoldSchema = z.strictObject({
  lastPunchDate: TimecardDateSchema.nullable(),
  punchDates: z.array(TimecardDateSchema),
  sickDates: z.array(TimecardDateSchema),
  holidayDates: z.array(TimecardDateSchema),
  payCodeDays: z.array(TimecardPayCodeDaySchema),
  unclassifiedPayCodes: z.array(z.string().min(1)),
});
export type SeparationTimecardFold = z.infer<typeof SeparationTimecardFoldSchema>;

export const TimecardDataColumnSchema = z.enum([
  "Schedule",
  "In",
  "Out",
  "Transfer",
  "Pay code",
  "Amount",
  "Shift",
  "Daily",
  "Period",
  "Absence",
]);
export type TimecardDataColumn = z.infer<typeof TimecardDataColumnSchema>;
export const TIMECARD_DATA_COLUMNS: readonly TimecardDataColumn[] = Object.freeze(
  TimecardDataColumnSchema.options,
);

function normalizeHeader(raw: string): string {
  return raw.replace(/\s+\d+$/u, "").replace(/\s+/gu, " ").trim().toLowerCase();
}

export function resolveTimecardColumns(
  headers: readonly string[],
): Readonly<Record<TimecardDataColumn, number>> {
  const normalized = headers.map(normalizeHeader);
  const resolved = new Map<TimecardDataColumn, number>();
  const missing: string[] = [];
  const ambiguous: string[] = [];
  for (const column of TIMECARD_DATA_COLUMNS) {
    const wanted = column.toLowerCase();
    const hits = normalized.flatMap((header, index) => (header === wanted ? [index] : []));
    const [only] = hits;
    if (hits.length === 0 || only === undefined) missing.push(column);
    else if (hits.length > 1) ambiguous.push(`${column} (${String(hits.length)}x)`);
    else resolved.set(column, only);
  }
  if (missing.length > 0 || ambiguous.length > 0) {
    throw new Error(
      "[new-kronos] timecard grid header row does not resolve the columns the separation read needs"
      + (missing.length > 0 ? ` — missing ${missing.join(", ")}` : "")
      + (ambiguous.length > 0 ? ` — ambiguous ${ambiguous.join(", ")}` : "")
      + ` — observed headers ${JSON.stringify(headers)}`,
    );
  }
  const at = (column: TimecardDataColumn): number => {
    const index = resolved.get(column);
    if (index === undefined) throw new Error(`[new-kronos] timecard column ${column} was not resolved`);
    return index;
  };
  return Object.freeze({
    Schedule: at("Schedule"),
    In: at("In"),
    Out: at("Out"),
    Transfer: at("Transfer"),
    "Pay code": at("Pay code"),
    Amount: at("Amount"),
    Shift: at("Shift"),
    Daily: at("Daily"),
    Period: at("Period"),
    Absence: at("Absence"),
  });
}

const CLOCK_TIME = /\d+:\d+\s*(?:AM|PM)/iu;
export function rowHasPunch(row: TimecardGridRow): boolean {
  return CLOCK_TIME.test(row.punchIn) || CLOCK_TIME.test(row.punchOut);
}

const SICK_PAY_CODE = /sick/iu;
const HOLIDAY_PAY_CODE = /holiday/iu;

export function classifyPayCode(payCode: string): "sick" | "holiday" | "unclassified" {
  if (SICK_PAY_CODE.test(payCode)) return "sick";
  if (HOLIDAY_PAY_CODE.test(payCode)) return "holiday";
  return "unclassified";
}

function chronological(dates: Iterable<string>): string[] {
  return [...new Set(dates)].sort((left, right) => {
    const [lm = "", ld = "", ly = ""] = left.split("/");
    const [rm = "", rd = "", ry = ""] = right.split("/");
    return `${ly}${lm}${ld}`.localeCompare(`${ry}${rm}${rd}`);
  });
}

export function foldSeparationTimecard(
  rows: readonly TimecardGridRow[],
  range: TimecardDateRange,
): SeparationTimecardFold {
  assertTimecardCoversRange(rows, range);
  const resolution = periodAlignedResolutionRange(range);
  const insideStart = startOfDay(range.start);
  const insideEnd = startOfDay(range.end);
  const punchDates: string[] = [];
  const sickDates: string[] = [];
  const holidayDates: string[] = [];
  const payCodeDays: TimecardPayCodeDay[] = [];
  const unclassified: string[] = [];
  for (const row of rows) {
    const date = formatTimecardDate(row.month, row.day, resolution);
    const at = startOfDay(parseTimecardDate(date, "resolved grid date"));
    if (at < insideStart || at > insideEnd) continue;
    if (rowHasPunch(row)) punchDates.push(date);
    const payCode = row.payCode.trim();
    if (payCode.length === 0) continue;
    payCodeDays.push({ date, payCode, amount: row.amount.trim() });
    const classification = classifyPayCode(payCode);
    if (classification === "sick") sickDates.push(date);
    else if (classification === "holiday") holidayDates.push(date);
    else unclassified.push(payCode);
  }
  const orderedPunches = chronological(punchDates);
  return SeparationTimecardFoldSchema.parse({
    lastPunchDate: orderedPunches.at(-1) ?? null,
    punchDates: orderedPunches,
    sickDates: chronological(sickDates),
    holidayDates: chronological(holidayDates),
    payCodeDays,
    unclassifiedPayCodes: [...new Set(unclassified)].sort(),
  });
}
