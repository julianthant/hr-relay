import { DateField, DatePicker as HeroDatePicker, I18nProvider, Label } from "@heroui/react";
import type { CalendarDate } from "@internationalized/date";
import { useId, useMemo, useRef, useState, type ComponentProps, type FocusEvent, type RefObject } from "react";
import { cn } from "../../lib/class-names.js";
import { Calendar, RangeCalendar } from "./primitives-calendar.js";
import {
  boundValues, dateInputOptions, dateInputView, dateValue, footerNode, formatDate, pickerTriggerLabel, rangeCommittable, rangeInvalid, rangeSelection, useSyncedRange,
  type DateBounds, type DateCalendarOptions, type DateLabel, type DateRangeLabels, type DateText, type DateValueFormat, type PartialYear, type TextDateFormat,
} from "./primitives-date-model.js";
import { Input } from "./primitives-text-input.js";
import { Popover, PopoverAnchor, PopoverContent } from "./primitives-popover.js";

function textDateValue(value: string): CalendarDate | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (match === null) return null;
  const [, month, day, year] = match;
  return dateValue(`${year}-${month?.padStart(2, "0")}-${day?.padStart(2, "0")}`);
}

function focusReturn(target: RefObject<HTMLElement | null>): () => void {
  return () => {
    if (target.current !== null && document.activeElement?.contains(target.current)) target.current.focus({ preventScroll: true });
  };
}

function leaveOnEnter({ key, target }: { key: string; target: EventTarget }) {
  if (key !== "Enter" || !(target instanceof HTMLElement) || target.getAttribute("role") !== "spinbutton") return;
  target.blur();
  target.focus();
}

function DateSegments() {
  return <DateField.Input className="ds-date-segments">{segment => <DateField.Segment segment={segment} />}</DateField.Input>;
}

function DateSuffixTrigger(props: ComponentProps<typeof HeroDatePicker.Trigger>) {
  return <DateField.Suffix><HeroDatePicker.Trigger {...props}><HeroDatePicker.TriggerIndicator /></HeroDatePicker.Trigger></DateField.Suffix>;
}

function DateTextInput({ name, label, value, onChange, textDateFormat, required, disabled, errorId }: {
  name: string | undefined; label: string; value: string; onChange: (value: string) => void; textDateFormat: TextDateFormat;
  required: boolean; disabled: boolean; errorId: string | undefined;
}) {
  const invalid = errorId === undefined ? {} : { "aria-describedby": errorId, "aria-invalid": true };
  return <Input name={name} autoComplete="off" type="text" inputMode="numeric" placeholder={textDateFormat} aria-label={label} {...invalid}
    required={required} disabled={disabled} value={value} onChange={event => onChange(event.target.value)} className="ds-date-text-input" />;
}

type DateEntryOptions = {
  value: string; onChange: (value: string) => void; onCommit: ((value: string) => void) | undefined;
  formats: { text: TextDateFormat; value: DateValueFormat }; onOpenChange: ((open: boolean) => void) | undefined;
};

function useDateEntry({ value, onChange, onCommit, formats, onOpenChange }: DateEntryOptions) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [partial, setPartial] = useState<PartialYear | null>(null);
  const calendarTrigger = useRef<HTMLButtonElement | null>(null);
  const live = useRef<{ open: boolean; published: { bases: string[]; next: string } | null }>({ open: false, published: null });
  const field = useRef<HTMLDivElement | null>(null);
  const selected = useMemo(() => formats.value === "us" ? textDateValue(value) : dateValue(value), [value, formats.value]);
  const pendingYear = partial !== null && (value === partial.base || value === partial.text) ? partial.date : null;
  const setOpen = (open: boolean) => {
    live.current.open = open;
    setCalendarOpen(open);
    onOpenChange?.(open);
  };
  const setDate = (date: CalendarDate | null) => {
    if (date !== null && date.year < 1000) {
      setPartial({ date, base: value, text: formatDate(date, String(date.year), formats) });
      return;
    }
    setPartial(null);
    const next = date === null ? "" : formats.value === "us" ? formatDate(date, String(date.year), formats) : date.toString();
    live.current.published = { bases: [live.current.published?.bases[0] ?? value, value], next };
    onChange(next);
    if (!live.current.open) return;
    setOpen(false);
    live.current.published = null;
    onCommit?.(next);
  };
  const publishHeld = () => {
    const unfilled = field.current?.querySelector('[role="spinbutton"][data-placeholder="true"]') instanceof Element;
    const held = unfilled ? "" : pendingYear && partial?.text;
    if (typeof held === "string" && held !== value && (pendingYear ?? selected) !== null) onChange(held);
    return held;
  };
  const finish = () => {
    if (field.current === null || live.current.open || !document.hasFocus()) return;
    const { published } = live.current;
    live.current.published = null;
    const held = publishHeld();
    onCommit?.(held ?? (published?.bases.includes(value) ? published.next : value));
  };
  const outside = (focused: Element | null) => field.current !== null && focused !== null && !focused.contains(field.current) && !field.current.contains(focused);
  const leaveCalendar = ({ currentTarget, relatedTarget }: FocusEvent) => {
    if (outside(relatedTarget) && !currentTarget.contains(relatedTarget)) publishHeld();
  };
  const closed = () => {
    focusReturn(calendarTrigger)();
    if (outside(document.activeElement)) finish();
  };
  return { calendarOpen, calendarTrigger, field, selected, pendingYear, setOpen, setDate, leaveCalendar, closed, finish };
}

export function DateInput({ name, label, value, onChange, range, text = {}, calendar = {}, className, disabled = false, required = false }: {
  name?: string; label: string | DateLabel; value: string; onChange: (value: string) => void;
  range?: DateBounds; text?: DateText; calendar?: DateCalendarOptions; className?: string; disabled?: boolean; required?: boolean;
}) {
  const { labelText, hideLabel, inline, textEntry, textDateFormat, valueFormat, errorId } = dateInputOptions(label, text);
  const { triggerLabel, footer, onOpenChange } = calendar;
  const { minimum, maximum } = boundValues(range);
  const id = useId();
  const entry = useDateEntry({ value, onChange, onCommit: text.onCommit, formats: { text: textDateFormat, value: valueFormat }, onOpenChange });
  const { calendarOpen, selected, setOpen, setDate } = entry;
  const pickerLabel = pickerTriggerLabel(labelText, triggerLabel, textEntry);
  const view = dateInputView({ textEntry, hideLabel, inline, className, name, controls: calendarOpen ? id : undefined });
  return <I18nProvider locale="en-US"><Popover open={calendarOpen} onOpenChange={setOpen}><PopoverAnchor asChild><HeroDatePicker ref={entry.field} isOpen={calendarOpen} onOpenChange={setOpen}
    shouldForceLeadingZeros name={view.pickerName} value={entry.pendingYear ?? selected} onChange={setDate} onBlur={entry.finish} minValue={minimum} maxValue={maximum}
    isInvalid={(value !== "" && selected === null) || undefined} isDisabled={disabled} isRequired={required}
    className={view.pickerClass}>
    <Label className={view.labelClass}>{labelText}</Label>
    <DateField.Group fullWidth className={view.groupClass} onKeyDownCapture={leaveOnEnter}>
      {textEntry
        ? <DateTextInput name={name} label={labelText} value={value} onChange={onChange} textDateFormat={textDateFormat} required={required} disabled={disabled} errorId={errorId} />
        : <DateSegments />}
      <DateSuffixTrigger ref={entry.calendarTrigger} aria-label={pickerLabel} aria-controls={view.controls} />
    </DateField.Group>
    </HeroDatePicker></PopoverAnchor>
    <PopoverContent id={id} title={pickerLabel} hideTitle hideClose align="end" sideOffset={4} onBlur={entry.leaveCalendar} onCloseAutoFocus={entry.closed} className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <Calendar label={pickerLabel} value={selected} onChange={setDate} minValue={minimum} maxValue={maximum} autoFocus />
      {footerNode(footer, next => setDate(dateValue(next)))}
    </PopoverContent>
  </Popover></I18nProvider>;
}

type EndpointPicker = {
  isOpen: boolean; onOpenChange: (open: boolean) => void; value: CalendarDate | null; isDisabled: boolean; isInvalid: true | undefined;
  minValue: CalendarDate | undefined; maxValue: CalendarDate | undefined; onChange: (date: CalendarDate | null) => void;
};

function RangeEndpoint({ picker, label, controls, onTriggerClick }: {
  picker: EndpointPicker; label: string; controls: string | undefined;
  onTriggerClick: NonNullable<ComponentProps<typeof HeroDatePicker.Trigger>["onClick"]>;
}) {
  return <HeroDatePicker className="ds-date-picker min-w-0 flex-1" shouldForceLeadingZeros {...picker}>
    <Label className="ds-date-label">{label}</Label>
    <DateField.Group fullWidth>
      <DateSegments />
      <DateSuffixTrigger aria-label={`Choose ${label.toLowerCase()} date range`} aria-controls={controls} onClick={onTriggerClick} />
    </DateField.Group>
  </HeroDatePicker>;
}

export function DateRangeInput({ label, value, onChange, onEdit, labels = {}, className, range, disabled = false }: {
  label: string; value: { from: string; to: string }; onChange: (value: { from: string; to: string }) => void; onEdit?: () => void;
  labels?: DateRangeLabels; className?: string; range?: DateBounds; disabled?: boolean;
}) {
  const [open, setOpen] = useState<"from" | "to" | null>(null);
  const [draft, setDraft] = useSyncedRange(value);
  const opener = useRef<HTMLElement | null>(null);
  const id = useId();
  const from = useMemo(() => dateValue(draft.from), [draft.from]);
  const to = useMemo(() => dateValue(draft.to), [draft.to]);
  const { minimum, maximum } = boundValues(range);
  const invalid = rangeInvalid(from, to, minimum, maximum);
  const changeEndpoint = (key: "from" | "to", date: CalendarDate | null) => {
    onEdit?.();
    const next = { ...draft, [key]: date?.toString() ?? "" };
    setDraft(next);
    if (rangeCommittable(dateValue(next.from), dateValue(next.to), minimum, maximum)) onChange(next);
  };
  const pickerFor = (key: "from" | "to", endpoint: CalendarDate | null): EndpointPicker => ({
    isOpen: open === key, isDisabled: disabled, value: endpoint,
    isInvalid: invalid || (draft[key] !== "" && endpoint === null) || undefined,
    minValue: key === "to" ? from ?? minimum : minimum, maxValue: key === "from" ? to ?? maximum : maximum,
    onChange: date => changeEndpoint(key, date),
    onOpenChange: next => {
      if (next && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
      setOpen(next ? key : null);
    },
  });
  const choose = ({ start, end }: { start: CalendarDate; end: CalendarDate }) => {
    const next = { from: start.toString(), to: end.toString() };
    setDraft(next);
    onChange(next);
    setOpen(null);
  };
  const onTriggerClick = (event: { currentTarget: unknown }) => { if (event.currentTarget instanceof HTMLButtonElement) opener.current = event.currentTarget; };
  const trigger = { controls: open !== null ? id : undefined, onTriggerClick };
  return <I18nProvider locale="en-US"><Popover open={open !== null} onOpenChange={next => { if (!next) setOpen(null); }}><PopoverAnchor asChild>
    <div role="group" aria-label={labels.group ?? label} className={cn("ds-date-range flex min-w-0 items-end gap-2", className)}>
      <RangeEndpoint key="from" picker={pickerFor("from", from)} label={labels.from ?? "Start"} {...trigger} />
      <RangeEndpoint key="to" picker={pickerFor("to", to)} label={labels.to ?? "End"} {...trigger} />
    </div></PopoverAnchor>
    <PopoverContent id={id} title={label} hideTitle hideClose align="center" onCloseAutoFocus={focusReturn(opener)} className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <RangeCalendar label={label} value={rangeSelection(from, to)} focusedValue={from ?? to ?? undefined} minValue={minimum} maxValue={maximum} disabled={disabled}
        onChange={choose} />
    </PopoverContent>
  </Popover></I18nProvider>;
}
