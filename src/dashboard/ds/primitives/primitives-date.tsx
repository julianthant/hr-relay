import { DateField, DatePicker as HeroDatePicker, I18nProvider, Label } from "@heroui/react";
import { parseDate, type CalendarDate } from "@internationalized/date";
import { useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { cn } from "../../lib/class-names.js";
import { Calendar, RangeCalendar } from "./primitives-calendar.js";
import { formatDate, rangeCommittable, rangeInvalid, useSyncedRange, type DateValueFormat, type PartialYear, type TextDateFormat } from "./primitives-date-model.js";
import { Input } from "./primitives-text-input.js";
import { Popover, PopoverAnchor, PopoverContent } from "./primitives-overlay.js";

function dateValue(value: string | undefined): CalendarDate | null {
  if (value === undefined || value === "") return null;
  try { return parseDate(value); } catch { return null; }
}

function boundValue(bound: "min" | "max", value: string | undefined): CalendarDate | undefined {
  if (value === undefined) return undefined;
  try { return parseDate(value); } catch { throw new Error(`DS_DATE_BOUND_INVALID: ${bound}="${value}" is not a calendar date`); }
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
  return <Input name={name} autoComplete="off" type="text" inputMode="numeric" placeholder={textDateFormat} aria-label={label} {...(errorId === undefined ? {} : { "aria-describedby": errorId, "aria-invalid": true })} required={required} disabled={disabled} value={value} onChange={event => onChange(event.target.value)} className="ds-date-text-input" />;
}

type DateEntryOptions = { value: string; onChange: (value: string) => void; formats: { text: TextDateFormat; value: DateValueFormat }; onOpenChange: ((open: boolean) => void) | undefined };

function useDateEntry({ value, onChange, formats, onOpenChange }: DateEntryOptions) {
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [partial, setPartial] = useState<PartialYear | null>(null);
  const calendarTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useFocusRestore(calendarTrigger);
  const selected = useMemo(() => formats.value === "us" ? textDateValue(value) : dateValue(value), [value, formats.value]);
  const pendingYear = partial !== null && (value === partial.base || value === partial.text) ? partial.date : null;
  const setOpen = (open: boolean) => { restoreFocus(!open); setCalendarOpen(open); onOpenChange?.(open); };
  const setDate = (date: CalendarDate | null) => {
    if (date !== null && date.year < 1000) { setPartial({ date, base: pendingYear !== null && partial !== null ? partial.base : value, text: formatDate(date, String(date.year), formats) }); return; }
    setPartial(null);
    onChange(date === null ? "" : formats.value === "us" ? formatDate(date, String(date.year), formats) : date.toString());
    if (calendarOpen) setOpen(false);
  };
  const leaveIncompleteYear = () => { if (pendingYear !== null && partial !== null && value !== partial.text) onChange(partial.text); };
  return { calendarOpen, calendarTrigger, selected, pendingYear, setOpen, setDate, leaveIncompleteYear };
}

function pickerTriggerLabel(label: string, triggerLabel: string | undefined, textEntry: boolean): string {
  return triggerLabel ?? `Choose ${label.toLowerCase()}${textEntry || /date$/iu.test(label) ? "" : " date"}`;
}

function dateInputView(options: { textEntry: boolean; hideLabel: boolean; inline: boolean; className: string | undefined; name: string | undefined; controls: string | undefined }) {
  const { textEntry, hideLabel, inline, className, name, controls } = options;
  return {
    pickerName: textEntry ? undefined : name,
    pickerClass: cn("ds-date-picker min-w-0", inline && "ds-date-picker--inline", textEntry && "ds-date-picker--text", className),
    labelClass: cn("ds-date-label", (textEntry || hideLabel) && "sr-only"),
    groupClass: textEntry ? "ds-date-text-group" : undefined,
    controls,
  };
}

function footerNode(footer: ReactNode | ((choose: (value: string) => void) => ReactNode), choose: (value: string) => void): ReactNode {
  return typeof footer === "function" ? footer(choose) : footer;
}

export function DateInput({ name, label, value, onChange, min, max, inline = false, className, textEntry = false, textDateFormat = "MM/DD/YYYY", valueFormat = textEntry ? "us" : "iso", disabled = false, required = false, onOpenChange, hideLabel = false, triggerLabel, footer, errorId }: {
  name?: string; label: string; value: string; onChange: (value: string) => void; min?: string; max?: string;
  inline?: boolean; className?: string; textEntry?: boolean; textDateFormat?: "M/D/YYYY" | "MM/DD/YYYY"; valueFormat?: "iso" | "us";
  disabled?: boolean; required?: boolean; onOpenChange?: (open: boolean) => void;
  hideLabel?: boolean; triggerLabel?: string; footer?: ReactNode | ((choose: (value: string) => void) => ReactNode);
  errorId?: string;
}) {
  const id = useId();
  const entry = useDateEntry({ value, onChange, formats: { text: textDateFormat, value: valueFormat }, onOpenChange });
  const { calendarOpen, selected, setOpen, setDate } = entry;
  const pickerLabel = pickerTriggerLabel(label, triggerLabel, textEntry);
  const view = dateInputView({ textEntry, hideLabel, inline, className, name, controls: calendarOpen ? id : undefined });
  return <I18nProvider locale="en-US"><Popover open={calendarOpen} onOpenChange={setOpen}><PopoverAnchor asChild><HeroDatePicker isOpen={calendarOpen} onOpenChange={setOpen}
    shouldForceLeadingZeros name={view.pickerName} value={entry.pendingYear ?? selected} onChange={setDate} onBlur={entry.leaveIncompleteYear} minValue={boundValue("min", min)} maxValue={boundValue("max", max)}
    isInvalid={(value !== "" && selected === null) || undefined} isDisabled={disabled} isRequired={required}
    className={view.pickerClass}>
    <Label className={view.labelClass}>{label}</Label>
    <DateField.Group fullWidth className={view.groupClass}>
      {textEntry ? <DateTextInput name={name} label={label} value={value} onChange={onChange} textDateFormat={textDateFormat} required={required} disabled={disabled} errorId={errorId} /> : <DateSegments />}
      <DateSuffixTrigger ref={entry.calendarTrigger} aria-label={pickerLabel} aria-controls={view.controls} />
    </DateField.Group>
    </HeroDatePicker></PopoverAnchor>
    <PopoverContent id={id} title={pickerLabel} hideTitle hideClose align="end" sideOffset={4} className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <Calendar label={pickerLabel} value={selected} onChange={setDate} minValue={boundValue("min", min)} maxValue={boundValue("max", max)} autoFocus />
      {footerNode(footer, next => setDate(dateValue(next)))}
    </PopoverContent>
  </Popover></I18nProvider>;
}

type EndpointPicker = {
  isOpen: boolean; onOpenChange: (open: boolean) => void; value: CalendarDate | null; isDisabled: boolean; isInvalid: true | undefined;
  minValue: CalendarDate | undefined; maxValue: CalendarDate | undefined; onChange: (date: CalendarDate | null) => void;
};

function RangeEndpoint({ picker, label, toolbar, showPrefix, controls, onTriggerClick }: {
  picker: EndpointPicker; label: string; toolbar: boolean; showPrefix: boolean; controls: string | undefined;
  onTriggerClick: NonNullable<ComponentProps<typeof HeroDatePicker.Trigger>["onClick"]>;
}) {
  return <HeroDatePicker className={cn("ds-date-picker min-w-0 flex-1", toolbar && "ds-date-picker--toolbar")} shouldForceLeadingZeros isRequired={toolbar} {...picker}>
    <Label className={cn("ds-date-label", toolbar && "sr-only")}>{label}</Label>
    <DateField.Group fullWidth>
      {showPrefix && <DateField.Prefix><span className="text-ui-muted">{label}</span></DateField.Prefix>}
      <DateSegments />
      <DateSuffixTrigger aria-label={`Choose ${label.toLowerCase()} date range`} aria-controls={controls} onClick={onTriggerClick} />
    </DateField.Group>
  </HeroDatePicker>;
}

export function DateRangeInput({ label, value, onChange, onEdit, fromLabel = "Start", toLabel = "End", variant = "field", className, min, max, disabled = false, groupLabel, hideEndpointLabels = false }: {
  label: string; value: { from: string; to: string }; onChange: (value: { from: string; to: string }) => void;
  onEdit?: () => void;
  fromLabel?: string; toLabel?: string; variant?: "field" | "toolbar"; className?: string;
  min?: string; max?: string; disabled?: boolean; groupLabel?: string; hideEndpointLabels?: boolean;
}) {
  const [open, setOpen] = useState<"from" | "to" | null>(null);
  const [draft, setDraft] = useSyncedRange(value);
  const opener = useRef<HTMLElement | null>(null);
  const id = useId();
  const restoreFocus = useFocusRestore(opener);
  const from = useMemo(() => dateValue(draft.from), [draft.from]);
  const to = useMemo(() => dateValue(draft.to), [draft.to]);
  const minimum = boundValue("min", min), maximum = boundValue("max", max);
  const invalid = rangeInvalid(from, to, minimum, maximum);
  const toolbar = variant === "toolbar";
  const changeOpen = (next: "from" | "to" | null) => { restoreFocus(!next); setOpen(next); };
  const changeEndpoint = (key: "from" | "to", date: CalendarDate | null) => {
    onEdit?.();
    const next = { ...draft, [key]: date?.toString() ?? "" };
    setDraft(next);
    if (rangeCommittable({ start: dateValue(next.from), end: dateValue(next.to), toolbar, minimum, maximum })) onChange(next);
  };
  const pickerFor = (key: "from" | "to", endpoint: CalendarDate | null): EndpointPicker => ({
    isOpen: open === key, isDisabled: disabled, value: endpoint,
    isInvalid: invalid || (draft[key] !== "" && endpoint === null) || undefined,
    minValue: key === "to" ? from ?? minimum : minimum, maxValue: key === "from" ? to ?? maximum : maximum,
    onChange: date => changeEndpoint(key, date),
    onOpenChange: next => {
      if (next && document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
      changeOpen(next ? key : null);
    },
  });
  const trigger = { controls: open !== null ? id : undefined, showPrefix: toolbar && !hideEndpointLabels, toolbar, onTriggerClick: (event: { currentTarget: unknown }) => { if (event.currentTarget instanceof HTMLButtonElement) opener.current = event.currentTarget; } };
  const selected = from && to && from.compare(to) <= 0 ? { start: from, end: to } : null;
  return <I18nProvider locale="en-US"><Popover open={open !== null} onOpenChange={next => { if (!next) changeOpen(null); }}><PopoverAnchor asChild><div role="group" aria-label={groupLabel ?? label} className={cn("ds-date-range flex min-w-0 items-end gap-2", className)}>
      <RangeEndpoint key="from" picker={pickerFor("from", from)} label={fromLabel} {...trigger} />
      <RangeEndpoint key="to" picker={pickerFor("to", to)} label={toLabel} {...trigger} />
    </div></PopoverAnchor>
    <PopoverContent id={id} title={label} hideTitle hideClose align="center" className={cn("date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)] !p-0")}>
      <RangeCalendar label={label} value={selected} focusedValue={from ?? to ?? undefined} minValue={minimum} maxValue={maximum} disabled={disabled}
        onChange={dates => { const next = { from: dates.start.toString(), to: dates.end.toString() }; setDraft(next); onChange(next); changeOpen(null); }} />
    </PopoverContent>
  </Popover></I18nProvider>;
}
