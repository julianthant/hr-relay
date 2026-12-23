import { parseDate, type CalendarDate } from "@internationalized/date";
import { useState, type ReactNode } from "react";
import { cn } from "../../lib/class-names.js";

type DateRangeValue = { from: string; to: string };
export type TextDateFormat = "M/D/YYYY" | "MM/DD/YYYY";
export type DateValueFormat = "iso" | "us";
export type DateFormats = { text: TextDateFormat; value: DateValueFormat };
type ShownDate = { kind: "date" | "short-year" | "impossible" | "unfilled"; text: string };
export type DateLabel = { text: string; hidden?: boolean; inline?: boolean };
export type DateText = { entry?: boolean; dateFormat?: TextDateFormat; valueFormat?: DateValueFormat; errorId?: string; onCommit?: (value: string) => void };
export type DateCalendarOptions = {
  triggerLabel?: string; footer?: ReactNode | ((choose: (value: string) => void) => ReactNode); onOpenChange?: (open: boolean) => void;
};
export type DateRangeLabels = { from?: string; to?: string; group?: string };

export type DateBounds = { min?: string; max?: string };

export function dateValue(value: string | undefined): CalendarDate | null {
  if (value === undefined || value === "") return null;
  try { return parseDate(value); } catch { return null; }
}

export function storedDate(value: string, format: DateValueFormat): CalendarDate | null {
  if (format === "iso") return dateValue(value);
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (match === null) return null;
  const [, month, day, year] = match;
  return dateValue(`${year}-${month?.padStart(2, "0")}-${day?.padStart(2, "0")}`);
}

function boundValue(bound: "min" | "max", value: string | undefined): CalendarDate | undefined {
  if (value === undefined) return undefined;
  try { return parseDate(value); } catch { throw new Error(`DS_DATE_BOUND_INVALID: ${bound}="${value}" is not a calendar date`); }
}

export function boundValues(range: DateBounds | undefined) {
  return { minimum: boundValue("min", range?.min), maximum: boundValue("max", range?.max) };
}

export function useSyncedRange(value: DateRangeValue) {
  const [draft, setDraft] = useState<DateRangeValue>(value);
  const [seen, setSeen] = useState<DateRangeValue>({ from: value.from, to: value.to });
  if (seen.from !== value.from || seen.to !== value.to) {
    setSeen({ from: value.from, to: value.to });
    setDraft({ from: value.from, to: value.to });
  }
  return [draft, setDraft] as const;
}

export function formatDate(date: CalendarDate, year: string, formats: DateFormats): string {
  const padded = formats.text === "MM/DD/YYYY" || formats.value === "iso";
  const month = padded ? String(date.month).padStart(2, "0") : String(date.month);
  const day = padded ? String(date.day).padStart(2, "0") : String(date.day);
  return formats.value === "us" ? `${month}/${day}/${year}` : `${year}-${month}-${day}`;
}

export function shownDate(field: HTMLElement, formats: DateFormats): ShownDate | null {
  const parts = ["year", "month", "day"].map(type => field.querySelector(`[role="spinbutton"][data-type="${type}"]`));
  if (parts.includes(null)) return null;
  if (parts.some(part => part?.getAttribute("data-placeholder") === "true")) return { kind: "unfilled", text: "" };
  const [year = "", month = "", day = ""] = parts.map(part => part?.textContent ?? "");
  const date = dateValue(`${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`);
  if (date === null || Number(year) === 0) return { kind: "impossible", text: "" };
  return { kind: Number(year) < 1000 ? "short-year" : "date", text: formatDate(date, year, formats) };
}

function outOfBounds(date: CalendarDate | null, minimum: CalendarDate | undefined, maximum: CalendarDate | undefined): boolean {
  return date !== null && ((minimum !== undefined && date.compare(minimum) < 0) || (maximum !== undefined && date.compare(maximum) > 0));
}

export function rangeInvalid(from: CalendarDate | null, to: CalendarDate | null, minimum: CalendarDate | undefined, maximum: CalendarDate | undefined): boolean {
  return (from !== null && to !== null && from.compare(to) > 0) || outOfBounds(from, minimum, maximum) || outOfBounds(to, minimum, maximum);
}

export function rangeSelection(start: CalendarDate | null, end: CalendarDate | null) {
  return start && end && start.compare(end) <= 0 ? { start, end } : null;
}

export function rangeCommittable(start: CalendarDate | null, end: CalendarDate | null, minimum: CalendarDate | undefined, maximum: CalendarDate | undefined): boolean {
  if (start && end && start.compare(end) > 0) return false;
  return !outOfBounds(start, minimum, maximum) && !outOfBounds(end, minimum, maximum);
}

export function pickerTriggerLabel(label: string, triggerLabel: string | undefined, textEntry: boolean): string {
  return triggerLabel ?? `Choose ${label.toLowerCase()}${textEntry || /date$/iu.test(label) ? "" : " date"}`;
}

export function dateInputView(options: { textEntry: boolean; hideLabel: boolean; inline: boolean; className: string | undefined; name: string | undefined; controls: string | undefined }) {
  const { textEntry, hideLabel, inline, className, name, controls } = options;
  return {
    pickerName: textEntry ? undefined : name,
    pickerClass: cn("ds-date-picker min-w-0", inline && "ds-date-picker--inline", textEntry && "ds-date-picker--text", className),
    labelClass: cn("ds-date-label", (textEntry || hideLabel) && "sr-only"),
    groupClass: textEntry ? "ds-date-text-group" : undefined,
    controls,
  };
}

export function footerNode(footer: ReactNode | ((choose: (value: string) => void) => ReactNode), choose: (value: string) => void): ReactNode {
  return typeof footer === "function" ? footer(choose) : footer;
}

export function dateInputOptions(label: string | DateLabel, text: DateText) {
  const { text: labelText, hidden: hideLabel = false, inline = false }: DateLabel = typeof label === "string" ? { text: label } : label;
  const { entry: textEntry = false, dateFormat: textDateFormat = "MM/DD/YYYY", valueFormat = textEntry ? "us" : "iso", errorId } = text;
  return { labelText, hideLabel, inline, textEntry, textDateFormat, valueFormat, errorId };
}
