import { Calendar as HeroCalendar, I18nProvider, RangeCalendar as HeroRangeCalendar } from "@heroui/react";
import type { CalendarDate } from "@internationalized/date";
import { useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsFocus, dsIcon } from "../theme/tokens.js";
import { BareButton, Button } from "./primitives-core.js";
import { boundValues, dateValue, rangeSelection, type DateBounds, type DateShortcut } from "./primitives-date-model.js";
import { Popover, PopoverContent, PopoverTrigger } from "./primitives-popover.js";

export function Calendar({ label, value, onChange, minValue, maxValue, autoFocus }: {
  label: string; value?: CalendarDate | null; onChange?: (date: CalendarDate) => void;
  minValue?: CalendarDate; maxValue?: CalendarDate; autoFocus?: boolean;
}) {
  return <HeroCalendar aria-label={label} className="ds-calendar" {...(autoFocus !== undefined ? { autoFocus } : {})}
    {...(value !== undefined ? { value } : {})} {...(onChange ? { onChange } : {})}
    {...(minValue ? { minValue } : {})} {...(maxValue ? { maxValue } : {})}>
    <HeroCalendar.Header>
      <HeroCalendar.YearPickerTrigger>
        <HeroCalendar.YearPickerTriggerHeading />
        <HeroCalendar.YearPickerTriggerIndicator />
      </HeroCalendar.YearPickerTrigger>
      <HeroCalendar.NavButton slot="previous" aria-label="Previous month" />
      <HeroCalendar.NavButton slot="next" aria-label="Next month" />
    </HeroCalendar.Header>
    <HeroCalendar.Grid>
      <HeroCalendar.GridHeader>{day => <HeroCalendar.HeaderCell>{day.slice(0, 2)}</HeroCalendar.HeaderCell>}</HeroCalendar.GridHeader>
      <HeroCalendar.GridBody>{date => <HeroCalendar.Cell date={date} />}</HeroCalendar.GridBody>
    </HeroCalendar.Grid>
    <HeroCalendar.YearPickerGrid>
      <HeroCalendar.YearPickerGridBody>{({ year }) => <HeroCalendar.YearPickerCell year={year} />}</HeroCalendar.YearPickerGridBody>
    </HeroCalendar.YearPickerGrid>
  </HeroCalendar>;
}

export function RangeCalendar({ label, value, onChange, onFirstDay, focusedValue, minValue, maxValue, today, disabled }: {
  label: string; value: { start: CalendarDate; end: CalendarDate } | null;
  onChange: (value: { start: CalendarDate; end: CalendarDate }) => void; onFirstDay?: (day: CalendarDate | null) => void;
  focusedValue?: CalendarDate; minValue?: CalendarDate; maxValue?: CalendarDate; today?: CalendarDate | null; disabled?: boolean;
}) {
  return <HeroRangeCalendar aria-label={label} className="ds-calendar" autoFocus={!onFirstDay} commitBehavior={onFirstDay ? "reset" : "select"}
    value={value} onChange={onChange} defaultFocusedValue={focusedValue} minValue={minValue} maxValue={maxValue} isDisabled={disabled}>
    {({ state }) => <div onBlur={event => event.stopPropagation()} ref={element => { if (element) onFirstDay?.(state.anchorDate); }}>
      <HeroRangeCalendar.Header>
        <HeroRangeCalendar.NavButton slot="previous" aria-label="Previous month" />
        <HeroRangeCalendar.Heading />
        <HeroRangeCalendar.NavButton slot="next" aria-label="Next month" />
      </HeroRangeCalendar.Header>
      <HeroRangeCalendar.Grid>
        <HeroRangeCalendar.GridHeader>{day => <HeroRangeCalendar.HeaderCell>{day.slice(0, 2)}</HeroRangeCalendar.HeaderCell>}</HeroRangeCalendar.GridHeader>
        <HeroRangeCalendar.GridBody className={today ? "ds-calendar-dated" : ""}>{date =>
          <HeroRangeCalendar.Cell date={date} className={today?.compare(date) === 0 ? "ds-calendar-today" : ""} />}</HeroRangeCalendar.GridBody>
      </HeroRangeCalendar.Grid>
    </div>}
  </HeroRangeCalendar>;
}

function ShortcutButton({ shortcut, close }: { shortcut: DateShortcut; close: () => void }) {
  return <BareButton type="button" className={cn("ds-menu-item ds-date-shortcut", dsFocus)} aria-pressed={shortcut.active} disabled={shortcut.disabled} onClick={() => {
    close();
    shortcut.onSelect();
  }}>{shortcut.label}{shortcut.active && <Check aria-hidden className="ds-menu-check ml-auto" />}</BareButton>;
}

export function DateRangeMenu({ label, name, summary, value, range, today, shortcuts, onChange }: {
  label: string; name: string; summary: string; value: { from: string; to: string }; range: DateBounds; today: string;
  shortcuts: readonly DateShortcut[]; onChange: (value: { from: string; to: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const first = useRef<CalendarDate | null>(null);
  const from = dateValue(value.from);
  const to = dateValue(value.to);
  const { minimum, maximum } = boundValues(range);
  const choose = (start: CalendarDate, end: CalendarDate) => {
    setOpen(false);
    onChange({ from: start.toString(), to: end.toString() });
  };
  return <I18nProvider locale="en-US"><Popover open={open} onOpenChange={next => !next && first.current ? choose(first.current, first.current) : setOpen(next)}>
    <PopoverTrigger asChild><Button className="ds-menu-trigger" aria-label={`${name}: ${summary}`} iconAfter={<ChevronDown aria-hidden className={dsIcon.md} />}>{summary}</Button></PopoverTrigger>
    <PopoverContent title={label} hideTitle hideClose className="ds-calendar-popover !w-auto" onEscapeKeyDown={() => { first.current = null; }}>
      <ul className="ds-date-shortcuts">{shortcuts.map(shortcut => <li key={shortcut.label}>
        <ShortcutButton shortcut={shortcut} close={() => setOpen(false)} />
      </li>)}</ul>
      <RangeCalendar label={label} value={rangeSelection(from, to)} focusedValue={to ?? from ?? undefined} today={dateValue(today)}
        minValue={minimum} maxValue={maximum} onFirstDay={day => { first.current = day; }} onChange={dates => choose(dates.start, dates.end)} />
    </PopoverContent>
  </Popover></I18nProvider>;
}
