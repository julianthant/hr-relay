const MILLISECONDS_PER_DAY = 86_400_000;
export const MILLISECONDS_PER_HOUR = 3_600_000;

export interface ActivityVolumeDateRange {
  from: string;
  to: string;
}

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

interface ZonedDateParts extends CalendarDate {
  hour: number;
  minute: number;
  second: number;
}

export function formatterForZone(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
      timeZone,
      calendar: "gregory",
      numberingSystem: "latn",
      era: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new RangeError(`activity volume: invalid IANA time zone ${String(timeZone)}`);
  }
}

export function partsAt(milliseconds: number, formatter: Intl.DateTimeFormat): ZonedDateParts {
  const parts = formatter.formatToParts(new Date(milliseconds));
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
  const era = value("era");
  const yearOfEra = Number(value("year"));
  const year = era === "BC" || era === "BCE" ? 1 - yearOfEra : yearOfEra;
  const result = {
    year,
    month: Number(value("month")),
    day: Number(value("day")),
    hour: Number(value("hour")),
    minute: Number(value("minute")),
    second: Number(value("second")),
  };
  if (Object.values(result).some((part) => !Number.isInteger(part))) {
    throw new RangeError("activity volume: time zone could not represent the requested instant");
  }
  return result;
}

export function compareDate(left: CalendarDate, right: CalendarDate): number {
  return left.year - right.year || left.month - right.month || left.day - right.day;
}

function parseRangeDate(value: string): CalendarDate | null {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (year < 0 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

export function calendarMilliseconds(date: CalendarDate): number {
  const value = new Date(0);
  value.setUTCHours(0, 0, 0, 0);
  value.setUTCFullYear(date.year, date.month - 1, date.day);
  return value.getTime();
}

function fromCalendarMilliseconds(milliseconds: number): CalendarDate {
  const date = new Date(milliseconds);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

export function addDays(date: CalendarDate, days: number): CalendarDate {
  return fromCalendarMilliseconds(calendarMilliseconds(date) + days * MILLISECONDS_PER_DAY);
}

export function daysInclusive(from: CalendarDate, to: CalendarDate): number {
  return (calendarMilliseconds(to) - calendarMilliseconds(from)) / MILLISECONDS_PER_DAY + 1;
}

export function parseValidRange(
  range: ActivityVolumeDateRange,
  caller = "activity volume",
): { from: CalendarDate; to: CalendarDate } {
  if (typeof range !== "object" || range === null
    || typeof range.from !== "string" || typeof range.to !== "string") {
    throw new RangeError(`${caller}: range must contain ordered valid YYYY-MM-DD dates from 0000 through 9999`);
  }
  const from = parseRangeDate(range.from);
  const to = parseRangeDate(range.to);
  if (from === null || to === null || compareDate(from, to) > 0) {
    throw new RangeError(`${caller}: range must contain ordered valid YYYY-MM-DD dates from 0000 through 9999`);
  }
  return { from, to };
}

function formatYear(year: number): string {
  if (year >= 0 && year <= 9999) return String(year).padStart(4, "0");
  return `${year < 0 ? "-" : "+"}${String(Math.abs(year)).padStart(6, "0")}`;
}

export function formatCalendarDate(date: CalendarDate): string {
  return `${formatYear(date.year)}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
}

function scalarUtc({ year, month, day, hour, minute, second }: ZonedDateParts): number {
  const value = new Date(0);
  value.setUTCHours(hour, minute, second, 0);
  value.setUTCFullYear(year, month - 1, day);
  return value.getTime();
}

export function firstInstantOfLocalDate(date: CalendarDate, formatter: Intl.DateTimeFormat): number {
  const target = calendarMilliseconds(date);
  let low = target - 48 * MILLISECONDS_PER_HOUR;
  let high = target + 48 * MILLISECONDS_PER_HOUR;
  const lowDate = (): CalendarDate => {
    const { year, month, day } = partsAt(low, formatter);
    return { year, month, day };
  };
  const highDate = (): CalendarDate => {
    const { year, month, day } = partsAt(high, formatter);
    return { year, month, day };
  };
  if (compareDate(lowDate(), date) >= 0 || compareDate(highDate(), date) < 0) {
    throw new RangeError(`activity volume: could not resolve local calendar date ${formatCalendarDate(date)}`);
  }

  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const { year, month, day } = partsAt(middle, formatter);
    if (compareDate({ year, month, day }, date) < 0) low = middle;
    else high = middle;
  }
  const resolved = partsAt(high, formatter);
  if (compareDate(resolved, date) !== 0) {
    throw new RangeError(`activity volume: local calendar date ${formatCalendarDate(date)} does not exist in the reporting time zone`);
  }
  return high;
}

export function formatInstant(milliseconds: number, formatter: Intl.DateTimeFormat): string {
  const parts = partsAt(milliseconds, formatter);
  const wholeSecond = Math.floor(milliseconds / 1000) * 1000;
  const offsetMinutes = (scalarUtc(parts) - wholeSecond) / 60_000;
  if (!Number.isInteger(offsetMinutes)) {
    return new Date(milliseconds).toISOString();
  }
  if (Math.abs(offsetMinutes) >= 24 * 60) {
    throw new RangeError("activity volume: could not resolve the reporting time zone offset");
  }
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absoluteOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absoluteOffset / 60)).padStart(2, "0")}:${String(absoluteOffset % 60).padStart(2, "0")}`;
  const fractional = String(((milliseconds % 1000) + 1000) % 1000).padStart(3, "0");
  return `${formatCalendarDate(parts)}T${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}:${String(parts.second).padStart(2, "0")}.${fractional}${offset}`;
}
