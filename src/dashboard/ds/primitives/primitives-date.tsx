import { DateField, DatePicker as HeroDatePicker, I18nProvider, Label } from "@heroui/react";
import type { CalendarDate } from "@internationalized/date";
import { useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { cn } from "../../lib/class-names.js";
import { Calendar, RangeCalendar } from "./primitives-calendar.js";
import { focusReturn, useDateEntry } from "./primitives-date-entry.js";
import {
  boundValues, dateInputOptions, dateInputView, dateValue, footerNode, pickerTriggerLabel, rangeCommittable, rangeInvalid, rangeSelection, useSyncedRange,
  type DateBounds, type DateCalendarOptions, type DateLabel, type DateRangeLabels, type DateText, type TextDateFormat,
} from "./primitives-date-model.js";
import { Input } from "./primitives-text-input.js";
import { Popover, PopoverAnchor, PopoverContent } from "./primitives-popover.js";

type DatePartProps = ComponentProps<typeof DateField.Segment> & { onShown: () => void };

function DatePart({ onShown, ...part }: DatePartProps) {
  const shown = useEffectEvent(onShown);
  useLayoutEffect(() => {
    shown();
  }, [part.segment.text]);
  return <DateField.Segment {...part} />;
}

function DateSegments({ onShown = () => undefined }: { onShown?: () => void }) {
  return <DateField.Input className="ds-date-segments">{segment => <DatePart segment={segment} onShown={onShown} />}</DateField.Input>;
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

export function DateInput({ name, label, value, onChange, range, text = {}, calendar = {}, className, disabled = false, required = false }: {
  name?: string; label: string | DateLabel; value: string; onChange: (value: string) => void;
  range?: DateBounds; text?: DateText; calendar?: DateCalendarOptions; className?: string; disabled?: boolean; required?: boolean;
}) {
  const { labelText, hideLabel, inline, textEntry, textDateFormat, valueFormat, errorId } = dateInputOptions(label, text);
  const { triggerLabel, footer, onOpenChange } = calendar;
  const { minimum, maximum } = boundValues(range);
  const id = useId();
  const entry = useDateEntry({ value, onChange, onCommit: text.onCommit, formats: { text: textDateFormat, value: valueFormat }, onOpenChange });
  const { calendarOpen, selected, setOpen, pick } = entry;
  const pickerLabel = pickerTriggerLabel(labelText, triggerLabel, textEntry);
  const view = dateInputView({ textEntry, hideLabel, inline, className, name, controls: calendarOpen ? id : undefined });
  return <I18nProvider locale="en-US"><Popover open={calendarOpen} onOpenChange={setOpen}><PopoverAnchor asChild><HeroDatePicker ref={entry.field} isOpen={calendarOpen} onOpenChange={setOpen}
    shouldForceLeadingZeros name={view.pickerName} value={entry.drawn} onChange={entry.draw} onBlur={entry.finish} minValue={minimum} maxValue={maximum}
    isInvalid={(value !== "" && selected === null) || undefined} isDisabled={disabled} isRequired={required}
    className={view.pickerClass}>
    <Label className={view.labelClass}>{labelText}</Label>
    <DateField.Group fullWidth className={view.groupClass} onKeyDownCapture={entry.keyed} onFocus={entry.enter} onBlur={entry.leavePart}>
      {textEntry
        ? <DateTextInput name={name} label={labelText} value={value} onChange={onChange} textDateFormat={textDateFormat} required={required} disabled={disabled} errorId={errorId} />
        : <DateSegments onShown={entry.publishShown} />}
      <DateSuffixTrigger ref={entry.calendarTrigger} aria-label={pickerLabel} aria-controls={view.controls} />
    </DateField.Group>
    </HeroDatePicker></PopoverAnchor>
    <PopoverContent data-slot="calendar-popover" id={id} title={pickerLabel} hideTitle hideClose align="end" sideOffset={4} onBlur={entry.leaveCalendar} onCloseAutoFocus={entry.closed}
      className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <Calendar label={pickerLabel} value={selected} focusedValue={entry.month} onChange={pick} minValue={minimum} maxValue={maximum} autoFocus />
      {footerNode(footer, next => pick(dateValue(next)))}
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
    <PopoverContent data-slot="calendar-popover" id={id} title={label} hideTitle hideClose align="center" onCloseAutoFocus={focusReturn(opener)}
      className="date-picker__popover ds-calendar-popover !w-auto !max-w-[calc(100vw-24px)]">
      <RangeCalendar label={label} value={rangeSelection(from, to)} focusedValue={from ?? to ?? undefined} minValue={minimum} maxValue={maximum} disabled={disabled}
        onChange={choose} />
    </PopoverContent>
  </Popover></I18nProvider>;
}
