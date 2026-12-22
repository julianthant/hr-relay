import { DateField, DatePicker as HeroDatePicker, I18nProvider, Label } from "@heroui/react";
import { parseDate, type CalendarDate } from "@internationalized/date";
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { CalendarDays } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon } from "../theme/tokens.js";
import { Button } from "./primitives-core.js";
import { Calendar, RangeCalendar } from "./primitives-calendar.js";
import {
  dateInputOptions, dateInputView, footerNode, formatDate, pickerTriggerLabel, rangeCommittable, rangeGroupLabel, rangeInvalid, rangeSelection, rangeTriggerLabel, useSyncedRange,
  type DateCalendarOptions, type DateLabel, type DateRangeLabels, type DateText, type DateValueFormat, type PartialYear, type TextDateFormat,
} from "./primitives-date-model.js";
import { Input } from "./primitives-text-input.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "./primitives-popover.js";

type DateBounds = { min?: string; max?: string };

function dateValue(value: string | undefined): CalendarDate | null {
  if (value === undefined || value === "") return null;
  try { return parseDate(value); } catch { return null; }
}

function boundValue(bound: "min" | "max", value: string | undefined): CalendarDate | undefined {
  if (value === undefined) return undefined;
  try { return parseDate(value); } catch { throw new Error(`DS_DATE_BOUND_INVALID: ${bound}="${value}" is not a calendar date`); }
}

function boundValues(range: DateBounds | undefined) {
  return { minimum: boundValue("min", range?.min), maximum: boundValue("max", range?.max) };
}

function textDateValue(value: string): CalendarDate | null {
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(value);
  if (match === null) return null;
  const [, month, day, year] = match;
  return dateValue(`${year}-${month?.padStart(2, "0")}-${day?.padStart(2, "0")}`);
}

function useFocusRestore(target: RefObject<HTMLElement | null>): (restore: boolean) => void {
  const frame = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (frame.current !== undefined) cancelAnimationFrame(frame.current); }, []);
  return restore => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    if (restore) frame.current = requestAnimationFrame(() => target.current?.focus({ preventScroll: true }));
  };
}

function DateSegments() {
  return <DateField.Input>{segment => <DateField.Segment segment={segment} />}</DateField.Input>;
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

type DateEntryOptions = { value: string; onChange: (value: string) => void; formats: { text: TextDateFormat; value: DateValueFormat }; onOpenChange: ((open: boolean) => void) | undefined };

function useDateEntry({ value, onChange, formats, onOpenChange }: DateEntryOptions) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [partial, setPartial] = useState<PartialYear | null>(null);
  const calendarTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useFocusRestore(calendarTrigger);
  const selected = useMemo(() => formats.value === "us" ? textDateValue(value) : dateValue(value), [value, formats.value]);
  const pendingYear = partial !== null && (value === partial.base || value === partial.text) ? partial.date : null;
  const setOpen = (open: boolean) => {
    restoreFocus(!open);
    setCalendarOpen(open);
    onOpenChange?.(open);
  };
  const setDate = (date: CalendarDate | null) => {
    if (date !== null && date.year < 1000) {
      setPartial({ date, base: pendingYear !== null && partial !== null ? partial.base : value, text: formatDate(date, String(date.year), formats) });
      return;
    }
    setPartial(null);
    onChange(date === null ? "" : formats.value === "us" ? formatDate(date, String(date.year), formats) : date.toString());
    if (calendarOpen) setOpen(false);
  };
  const leaveIncompleteYear = () => { if (pendingYear !== null && partial !== null && value !== partial.text) onChange(partial.text); };
  return { calendarOpen, calendarTrigger, selected, pendingYear, setOpen, setDate, leaveIncompleteYear };
}

export function DateInput({ name, label, value, onChange, range, text = {}, calendar = {}, className, disabled = false, required = false }: {
  name?: string; label: string | DateLabel; value: string; onChange: (value: string) => void;
  range?: DateBounds; text?: DateText; calendar?: DateCalendarOptions; className?: string; disabled?: boolean; required?: boolean;
}) {
  const { labelText, hideLabel, inline, textEntry, textDateFormat, valueFormat, errorId } = dateInputOptions(label, text);
  const { triggerLabel, footer, onOpenChange } = calendar;
  const { minimum, maximum } = boundValues(range);
  const id = useId();
  const entry = useDateEntry({ value, onChange, formats: { text: textDateFormat, value: valueFormat }, onOpenChange });
  const { calendarOpen, selected, setOpen, setDate } = entry;
  const pickerLabel = pickerTriggerLabel(labelText, triggerLabel, textEntry);
  const view = dateInputView({ textEntry, hideLabel, inline, className, name, controls: calendarOpen ? id : undefined });
  return <I18nProvider locale="en-US"><Popover open={calendarOpen} onOpenChange={setOpen}><PopoverAnchor asChild><HeroDatePicker isOpen={calendarOpen} onOpenChange={setOpen}
    shouldForceLeadingZeros name={view.pickerName} value={entry.pendingYear ?? selected} onChange={setDate} onBlur={entry.leaveIncompleteYear} minValue={minimum} maxValue={maximum}
    isInvalid={(value !== "" && selected === null) || undefined} isDisabled={disabled} isRequired={required}
    className={view.pickerClass}>
    <Label className={view.labelClass}>{labelText}</Label>
    <DateField.Group fullWidth className={view.groupClass}>
      {textEntry
        ? <DateTextInput name={name} label={labelText} value={value} onChange={onChange} textDateFormat={textDateFormat} required={required} disabled={disabled} errorId={errorId} />
        : <DateSegments />}
      <DateSuffixTrigger ref={entry.calendarTrigger} aria-label={pickerLabel} aria-controls={view.controls} />
    </DateField.Group>
    </HeroDatePicker></PopoverAnchor>
    <PopoverContent id={id} title={pickerLabel} hideTitle hideClose align="end" sideOffset={4} className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <Calendar label={pickerLabel} value={selected} onChange={setDate} minValue={minimum} maxValue={maximum} autoFocus />
      {footerNode(footer, next => setDate(dateValue(next)))}
    </PopoverContent>
  </Popover></I18nProvider>;
}

type EndpointPicker = {
  isOpen: boolean; onOpenChange: (open: boolean) => void; value: CalendarDate | null; isDisabled: boolean; isInvalid: true | undefined;
  minValue: CalendarDate | undefined; maxValue: CalendarDate | undefined; onChange: (date: CalendarDate | null) => void;
};

function RangeEndpoint({ picker, label, toolbar, controls, onTriggerClick }: {
  picker: EndpointPicker; label: string; toolbar: boolean; controls: string | undefined;
  onTriggerClick: NonNullable<ComponentProps<typeof HeroDatePicker.Trigger>["onClick"]>;
}) {
  return <HeroDatePicker className={cn("ds-date-picker min-w-0", toolbar ? "ds-date-picker--toolbar" : "flex-1")} shouldForceLeadingZeros isRequired={toolbar} {...picker}>
    <Label className={cn("ds-date-label", toolbar && "sr-only")}>{label}</Label>
    <DateField.Group fullWidth={!toolbar}>
      <DateSegments />
      {!toolbar && <DateSuffixTrigger aria-label={`Choose ${label.toLowerCase()} date range`} aria-controls={controls} onClick={onTriggerClick} />}
    </DateField.Group>
  </HeroDatePicker>;
}

function RangePopover({ id, title, toolbar, endpoints, footer, children }: { id: string; title: string; toolbar: boolean; endpoints: ReactNode; footer: ReactNode; children: ReactNode }) {
  return <PopoverContent id={id} title={title} hideTitle hideClose align={toolbar ? "start" : "center"} className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)] !p-0">
    {toolbar && endpoints}{children}{footer}
  </PopoverContent>;
}

export function DateRangeInput({ label, value, onChange, onEdit, labels = {}, variant = "field", className, range, disabled = false, renderFooter }: {
  label: string; value: { from: string; to: string }; onChange: (value: { from: string; to: string }) => void; onEdit?: () => void;
  labels?: DateRangeLabels; variant?: "field" | "toolbar"; className?: string; range?: DateBounds; disabled?: boolean; renderFooter?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState<"from" | "to" | null>(null);
  const [draft, setDraft] = useSyncedRange(value);
  const opener = useRef<HTMLElement | null>(null);
  const id = useId();
  const restoreFocus = useFocusRestore(opener);
  const from = useMemo(() => dateValue(draft.from), [draft.from]);
  const to = useMemo(() => dateValue(draft.to), [draft.to]);
  const { minimum, maximum } = boundValues(range);
  const invalid = rangeInvalid(from, to, minimum, maximum);
  const toolbar = variant === "toolbar";
  const changeOpen = (next: "from" | "to" | null) => {
    restoreFocus(!next);
    setOpen(next);
  };
  const changeEndpoint = (key: "from" | "to", date: CalendarDate | null) => {
    onEdit?.();
    const next = { ...draft, [key]: date?.toString() ?? "" };
    setDraft(next);
    if (rangeCommittable({ start: dateValue(next.from), end: dateValue(next.to), toolbar, minimum, maximum })) onChange(next);
  };
  const pickerFor = (key: "from" | "to", endpoint: CalendarDate | null): EndpointPicker => ({
    isOpen: !toolbar && open === key, isDisabled: disabled, value: endpoint,
    isInvalid: invalid || (draft[key] !== "" && endpoint === null) || undefined,
    minValue: key === "to" ? from ?? minimum : minimum, maxValue: key === "from" ? to ?? maximum : maximum,
    onChange: date => changeEndpoint(key, date),
    onOpenChange: next => {
      if (toolbar) return;
      if (next && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
      changeOpen(next ? key : null);
    },
  });
  const onTriggerClick = (event: { currentTarget: unknown }) => { if (event.currentTarget instanceof HTMLButtonElement) opener.current = event.currentTarget; };
  const trigger = { controls: open !== null ? id : undefined, toolbar, onTriggerClick };
  const endpoints = <div role="group" aria-label={rangeGroupLabel(labels, label)} className={cn("ds-date-range flex min-w-0 items-end gap-2", toolbar ? "items-center px-3 pb-2 pt-3" : className)}>
    <RangeEndpoint key="from" picker={pickerFor("from", from)} label={labels.from ?? "Start"} {...trigger} />
    {toolbar && <span aria-hidden className="text-ui-muted">–</span>}
    <RangeEndpoint key="to" picker={pickerFor("to", to)} label={labels.to ?? "End"} {...trigger} />
  </div>;
  const popover = { id, title: label, toolbar, endpoints, footer: renderFooter?.(() => changeOpen(null)) };
  return <I18nProvider locale="en-US"><Popover open={open !== null} onOpenChange={next => changeOpen(next ? "from" : null)}>
    {toolbar ? <PopoverTrigger asChild><Button variant="outline" disabled={disabled} aria-label={rangeTriggerLabel(labels, label)} className={cn("ds-filter-trigger", className)}
      icon={<CalendarDays aria-hidden className={dsIcon.md} />} onClick={onTriggerClick}>{labels.summary}</Button></PopoverTrigger> : <PopoverAnchor asChild>{endpoints}</PopoverAnchor>}
    <RangePopover {...popover}>
      <RangeCalendar label={label} value={rangeSelection(from, to)} focusedValue={from ?? to ?? undefined} minValue={minimum} maxValue={maximum} disabled={disabled}
        onChange={dates => { const next = { from: dates.start.toString(), to: dates.end.toString() }; setDraft(next); onChange(next); changeOpen(null); }} />
    </RangePopover>
  </Popover></I18nProvider>;
}
