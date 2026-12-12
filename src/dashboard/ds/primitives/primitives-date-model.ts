import type { CalendarDate } from "@internationalized/date";
import { useState } from "react";

type DateRangeValue = { from: string; to: string };
export type TextDateFormat = "M/D/YYYY" | "MM/DD/YYYY";
export type DateValueFormat = "iso" | "us";
export type PartialYear = { date: CalendarDate; base: string; text: string };

export function useSyncedRange(value: DateRangeValue) {
  const [draft, setDraft] = useState<DateRangeValue>(value);
  const [seen, setSeen] = useState<DateRangeValue>({ from: value.from, to: value.to });
  if (seen.from !== value.from || seen.to !== value.to) {
    setSeen({ from: value.from, to: value.to });
    setDraft({ from: value.from, to: value.to });
  }
  return [draft, setDraft] as const;
}

export function formatDate(date: CalendarDate, year: string, formats: { text: TextDateFormat; value: DateValueFormat }): string {
  const padded = formats.text === "MM/DD/YYYY" || formats.value === "iso";
  const month = padded ? String(date.month).padStart(2, "0") : String(date.month);
  const day = padded ? String(date.day).padStart(2, "0") : String(date.day);
  return formats.value === "us" ? `${month}/${day}/${year}` : `${year}-${month}-${day}`;
}

function outOfBounds(date: CalendarDate | null, minimum: CalendarDate | undefined, maximum: CalendarDate | undefined): boolean {
  return date !== null && ((minimum !== undefined && date.compare(minimum) < 0) || (maximum !== undefined && date.compare(maximum) > 0));
}

export function rangeInvalid(from: CalendarDate | null, to: CalendarDate | null, minimum: CalendarDate | undefined, maximum: CalendarDate | undefined): boolean {
  return (from !== null && to !== null && from.compare(to) > 0) || outOfBounds(from, minimum, maximum) || outOfBounds(to, minimum, maximum);
}

export function rangeCommittable(options: { start: CalendarDate | null; end: CalendarDate | null; toolbar: boolean; minimum: CalendarDate | undefined; maximum: CalendarDate | undefined }): boolean {
  const { start, end, toolbar, minimum, maximum } = options;
  if (toolbar && (!start || !end)) return false;
  if (start && end && start.compare(end) > 0) return false;
  return !outOfBounds(start, minimum, maximum) && !outOfBounds(end, minimum, maximum);
}
