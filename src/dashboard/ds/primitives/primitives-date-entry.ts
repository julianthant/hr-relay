import type { CalendarDate } from "@internationalized/date";
import { useMemo, useRef, useState, type FocusEvent, type RefObject } from "react";
import { dateValue, formatDate, type DateValueFormat, type HeldDate, type TextDateFormat } from "./primitives-date-model.js";

function textDateValue(value: string): CalendarDate | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (match === null) return null;
  const [, month, day, year] = match;
  return dateValue(`${year}-${month?.padStart(2, "0")}-${day?.padStart(2, "0")}`);
}

export function focusReturn(target: RefObject<HTMLElement | null>): () => void {
  return () => {
    if (target.current !== null && document.activeElement?.contains(target.current)) target.current.focus({ preventScroll: true });
  };
}

function leaveOnEnter({ key, target }: { key: string; target: EventTarget }) {
  if (key !== "Enter" || !(target instanceof HTMLElement) || target.getAttribute("role") !== "spinbutton") return;
  target.blur();
  target.focus();
}

type DateEntryOptions = {
  value: string; onChange: (value: string) => void; onCommit: ((value: string) => void) | undefined; onLeftEmpty: (() => void) | undefined;
  formats: { text: TextDateFormat; value: DateValueFormat }; onOpenChange: ((open: boolean) => void) | undefined;
};

function useEntryState({ value, formats }: DateEntryOptions) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [erasing, setErasing] = useState(false);
  const [held, setHeld] = useState<HeldDate | null>(null);
  const calendarTrigger = useRef<HTMLButtonElement | null>(null);
  const live = useRef<{ open: boolean; published: { bases: string[]; next: string } | null }>({ open: false, published: null });
  const field = useRef<HTMLDivElement | null>(null);
  const selected = useMemo(() => formats.value === "us" ? textDateValue(value) : dateValue(value), [value, formats.value]);
  const current = held !== null && (value === held.base || value === held.text) ? held : null;
  return { calendarOpen, setCalendarOpen, erasing, setErasing, held: current, setHeld, calendarTrigger, live, field, selected };
}

type EntryState = ReturnType<typeof useEntryState>;

function dateChanges({ value, onChange, onCommit, formats, onOpenChange }: DateEntryOptions, { live, setCalendarOpen, setErasing, setHeld }: EntryState) {
  const setOpen = (open: boolean) => {
    live.current.open = open;
    setCalendarOpen(open);
    onOpenChange?.(open);
  };
  const setDate = (date: CalendarDate | null) => {
    const next = date === null ? "" : formatDate(date, String(date.year), formats);
    if (date !== null && date.year < 1000) {
      setHeld({ date, base: value, text: next });
      return;
    }
    setHeld(null);
    live.current.published = { bases: [live.current.published?.bases[0] ?? value, value], next };
    onChange(next);
    if (!live.current.open) return;
    setHeld(date && { date: date.copy(), base: next, text: next });
    setErasing(false);
    setOpen(false);
    live.current.published = null;
    onCommit?.(next);
  };
  return { setOpen, setDate };
}

function dateLeaving({ value, onChange, onCommit, onLeftEmpty }: DateEntryOptions, { live, field, held, setHeld, selected, setErasing, calendarTrigger }: EntryState) {
  const leaveEmpty = () => {
    live.current.published = null;
    if (onLeftEmpty !== undefined) {
      setHeld(selected && { date: selected.copy(), base: value, text: value });
      onLeftEmpty();
    } else if (value !== "" && (held?.date ?? selected) !== null) onChange("");
    return "";
  };
  const publishHeld = () => {
    if (field.current?.querySelector('[role="spinbutton"][data-placeholder="true"]') instanceof Element) return leaveEmpty();
    if (held !== null && held.text !== value) onChange(held.text);
    return held?.text;
  };
  const finish = () => {
    if (field.current === null || live.current.open || !document.hasFocus()) return;
    const { published } = live.current;
    live.current.published = null;
    setErasing(false);
    onCommit?.(publishHeld() ?? (published?.bases.includes(value) ? published.next : value));
  };
  const keyed = (event: { key: string; target: EventTarget }) => {
    live.current.published = null;
    setErasing(event.key === "Backspace" || event.key === "Delete");
    leaveOnEnter(event);
  };
  const outside = (focused: Element | null) => field.current !== null && focused !== null && !focused.contains(field.current) && !field.current.contains(focused);
  const leaveCalendar = ({ currentTarget, relatedTarget }: FocusEvent) => {
    if (outside(relatedTarget) && !currentTarget.contains(relatedTarget)) publishHeld();
  };
  const closed = () => {
    focusReturn(calendarTrigger)();
    if (outside(document.activeElement)) finish();
  };
  return { keyed, leaveCalendar, closed, finish };
}

export function useDateEntry(options: DateEntryOptions) {
  const state = useEntryState(options);
  const { calendarOpen, calendarTrigger, field, selected, held, erasing } = state;
  return { calendarOpen, calendarTrigger, field, selected, erasing, shown: held?.date ?? selected, ...dateChanges(options, state), ...dateLeaving(options, state) };
}
