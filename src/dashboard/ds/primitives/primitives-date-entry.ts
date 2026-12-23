import type { CalendarDate } from "@internationalized/date";
import { useMemo, useRef, useState, type FocusEvent, type RefObject } from "react";
import { formatDate, shownDate, storedDate, type DateFormats } from "./primitives-date-model.js";

export function focusReturn(target: RefObject<HTMLElement | null>): () => void {
  return () => {
    if (target.current !== null && document.activeElement?.contains(target.current)) target.current.focus({ preventScroll: true });
  };
}

function isDatePart(element: EventTarget | null): element is HTMLElement {
  return element instanceof HTMLElement && element.getAttribute("role") === "spinbutton";
}

function leaveOnEnter({ key, target }: { key: string; target: EventTarget }) {
  if (key !== "Enter" || !isDatePart(target)) return;
  target.blur();
  target.focus();
}

type DateEntryOptions = {
  value: string; onChange: (value: string) => void; onCommit: ((value: string) => void) | undefined;
  formats: DateFormats; onOpenChange: ((open: boolean) => void) | undefined;
};

function useEntryState({ value, formats }: DateEntryOptions) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [drawn, setDrawn] = useState(() => ({ text: value, date: storedDate(value, formats.value) }));
  if (drawn.text !== value) setDrawn({ text: value, date: storedDate(value, formats.value) });
  const calendarTrigger = useRef<HTMLButtonElement | null>(null);
  const live = useRef({ open: false, entered: false });
  const field = useRef<HTMLDivElement | null>(null);
  const selected = useMemo(() => storedDate(value, formats.value), [value, formats.value]);
  return { calendarOpen, setCalendarOpen, drawn, setDrawn, calendarTrigger, live, field, selected };
}

type EntryState = ReturnType<typeof useEntryState>;

function dateChanges({ value, onChange, onCommit, formats, onOpenChange }: DateEntryOptions, { live, field, drawn, setDrawn, setCalendarOpen }: EntryState) {
  const setOpen = (open: boolean) => {
    live.current.open = open;
    if (open) live.current.entered = true;
    setCalendarOpen(open);
    onOpenChange?.(open);
  };
  const publish = (text: string, date = drawn.date) => {
    setDrawn({ text, date });
    if (text !== value) onChange(text);
  };
  const draw = (date: CalendarDate | null) => {
    const parts = field.current;
    const typing = parts === null || parts.contains(document.activeElement);
    if (date === null || typing || shownDate(parts, formats)?.kind === "impossible") setDrawn({ text: drawn.text, date });
    else publish(date.year < 1000 ? "" : formatDate(date, String(date.year), formats), date);
  };
  const publishShown = () => {
    if (field.current === null || !field.current.contains(document.activeElement)) return;
    const shown = shownDate(field.current, formats);
    if (shown !== null) publish(shown.kind === "date" ? shown.text : "");
  };
  const pick = (date: CalendarDate | null) => {
    if (date === null) return;
    if (date.year < 1000) {
      publish("", date);
      return;
    }
    const text = formatDate(date, String(date.year), formats);
    publish(text, date.copy());
    setOpen(false);
    live.current.entered = false;
    onCommit?.(text);
  };
  return { setOpen, publish, draw, publishShown, pick };
}

function dateLeaving({ value, onCommit, formats }: DateEntryOptions, { live, field, selected, calendarTrigger }: EntryState, { publish }: ReturnType<typeof dateChanges>) {
  const finish = () => {
    if (field.current === null || live.current.open || !live.current.entered || !document.hasFocus()) return;
    live.current.entered = false;
    const shown = shownDate(field.current, formats)?.text ?? value;
    const text = selected !== null && shown === formatDate(selected, String(selected.year), formats) ? value : shown;
    if (text !== "" && text !== value) publish(text);
    onCommit?.(text);
  };
  const enter = () => { live.current.entered = true; };
  const leavePart = ({ target, relatedTarget }: FocusEvent) => {
    if (field.current === null || !isDatePart(target) || (isDatePart(relatedTarget) && field.current.contains(relatedTarget))) return;
    if (shownDate(field.current, formats)?.kind === "impossible") publish("", null);
  };
  const outside = (focused: Element | null) => field.current !== null && focused !== null && !focused.contains(field.current) && !field.current.contains(focused);
  const leaveCalendar = ({ currentTarget, relatedTarget }: FocusEvent) => {
    if (!outside(relatedTarget) || currentTarget.contains(relatedTarget)) return;
    live.current.open = false;
    finish();
  };
  const closed = () => {
    focusReturn(calendarTrigger)();
    if (outside(document.activeElement)) finish();
  };
  return { enter, leavePart, leaveCalendar, closed, finish };
}

export function useDateEntry(options: DateEntryOptions) {
  const state = useEntryState(options);
  const changes = dateChanges(options, state);
  const { calendarOpen, calendarTrigger, field, selected, drawn } = state;
  const month = drawn.date !== null && drawn.date.year >= 1000 ? drawn.date : undefined;
  return { calendarOpen, calendarTrigger, field, selected, month, drawn: drawn.date, keyed: leaveOnEnter, ...changes, ...dateLeaving(options, state, changes) };
}
