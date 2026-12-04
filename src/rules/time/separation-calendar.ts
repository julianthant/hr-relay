import { z } from "zod";
import { PACIFIC_TIME_ZONE } from "../../models/dashboard/search-calendar.js";
import { IsoInstantSchema } from "../identity/ids.js";

/** `MM/DD/YYYY`, the spelling Kuali, UCPath Smart HR and WFD all render. */
export const SeparationDateSchema = z.string().regex(
  /^(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])\/\d{4}$/u,
  "a separation date must be MM/DD/YYYY",
);

const DAY_MS = 24 * 60 * 60 * 1000;

/** Reject calendar rollover instead of normalizing an invalid date. */
export function parseSeparationDate(value: string): number | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(value);
  if (match === null) return null;
  const [, month = "", day = "", year = ""] = match;
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day));
  const round = new Date(at);
  if (round.getUTCFullYear() !== Number(year)) return null;
  if (round.getUTCMonth() + 1 !== Number(month)) return null;
  if (round.getUTCDate() !== Number(day)) return null;
  return at;
}

export function requireEpoch(value: string, label: string): number {
  const at = parseSeparationDate(value);
  if (at === null) {
    throw new Error(
      `${label} ${JSON.stringify(value)} is not a real MM/DD/YYYY calendar day; every producer feeding `
      + "this fold parses its own dates, so an unparseable one here means a caller fabricated it",
    );
  }
  return at;
}

/** UTC epoch milliseconds → `MM/DD/YYYY`. */
export function formatSeparationDate(at: number): string {
  const value = new Date(at);
  const month = String(value.getUTCMonth() + 1).padStart(2, "0");
  const day = String(value.getUTCDate()).padStart(2, "0");
  return SeparationDateSchema.parse(`${month}/${day}/${String(value.getUTCFullYear())}`);
}

/** `left` is strictly later than `right`. Both must be real calendar days. */
export function isLaterSeparationDate(left: string, right: string): boolean {
  return requireEpoch(left, "date") > requireEpoch(right, "date");
}

/** The later of two dates; ties return `left`. */
export function laterOf(left: string, right: string): string {
  return isLaterSeparationDate(right, left) ? right : left;
}

export function addSeparationDays(value: string, days: number): string {
  return formatSeparationDate(requireEpoch(value, "date") + days * DAY_MS);
}

/** Shift a date by whole months, clamping the day to the target month's length; clamping lands WIDER, and wider is the safe direction for a read window. */
export function shiftMonths(value: string, months: number): string {
  const at = new Date(requireEpoch(value, "date"));
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth() + months;
  const lastDayOfTarget = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(at.getUTCDate(), lastDayOfTarget);
  return formatSeparationDate(Date.UTC(year, month, day));
}

/** The Pacific calendar day an instant falls on, as `MM/DD/YYYY`; `Intl` rather than an offset table, because US Pacific observes DST and this comparison decides a real separation. */
export function pacificCalendarDay(instant: string): string {
  const at = new Date(IsoInstantSchema.parse(instant));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at);
  const part = (type: string): string => parts.find((entry) => entry.type === type)?.value ?? "";
  return SeparationDateSchema.parse(`${part("month")}/${part("day")}/${part("year")}`);
}
