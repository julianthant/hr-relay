import { Calendar as HeroCalendar, RangeCalendar as HeroRangeCalendar } from "@heroui/react";
import type { CalendarDate } from "@internationalized/date";

export function Calendar({ label, value, focusedValue, onChange, minValue, maxValue, autoFocus, stock = false }: {
  label: string; value?: CalendarDate | null; focusedValue?: CalendarDate | undefined; onChange?: (date: CalendarDate) => void;
  minValue?: CalendarDate; maxValue?: CalendarDate; autoFocus?: boolean; stock?: boolean;
}) {
  return <HeroCalendar aria-label={label} className={stock ? "ds-calendar" : "ds-calendar ds-calendar-compact"}
    {...(autoFocus !== undefined ? { autoFocus } : {})}
    {...(value !== undefined ? { value } : {})} {...(focusedValue ? { defaultFocusedValue: focusedValue } : {})} {...(onChange ? { onChange } : {})}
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
      <HeroCalendar.GridHeader>{day => <HeroCalendar.HeaderCell>{stock ? day : day.slice(0, 2)}</HeroCalendar.HeaderCell>}</HeroCalendar.GridHeader>
      <HeroCalendar.GridBody>{date => <HeroCalendar.Cell date={date} />}</HeroCalendar.GridBody>
    </HeroCalendar.Grid>
    <HeroCalendar.YearPickerGrid>
      <HeroCalendar.YearPickerGridBody>{({ year }) => <HeroCalendar.YearPickerCell year={year} />}</HeroCalendar.YearPickerGridBody>
    </HeroCalendar.YearPickerGrid>
  </HeroCalendar>;
}

export function RangeCalendar({ label, value, onChange, focusedValue, minValue, maxValue, disabled }: {
  label: string; value: { start: CalendarDate; end: CalendarDate } | null;
  onChange: (value: { start: CalendarDate; end: CalendarDate }) => void;
  focusedValue?: CalendarDate; minValue?: CalendarDate; maxValue?: CalendarDate; disabled?: boolean;
}) {
  return <HeroRangeCalendar aria-label={label} className="ds-calendar ds-calendar-compact" autoFocus
    value={value} onChange={onChange} defaultFocusedValue={focusedValue} minValue={minValue} maxValue={maxValue} isDisabled={disabled}><div onBlur={event => event.stopPropagation()}>
    <HeroRangeCalendar.Header>
      <HeroRangeCalendar.NavButton slot="previous" aria-label="Previous month" />
      <HeroRangeCalendar.Heading />
      <HeroRangeCalendar.NavButton slot="next" aria-label="Next month" />
    </HeroRangeCalendar.Header>
    <HeroRangeCalendar.Grid>
      <HeroRangeCalendar.GridHeader>{day => <HeroRangeCalendar.HeaderCell>{day.slice(0, 2)}</HeroRangeCalendar.HeaderCell>}</HeroRangeCalendar.GridHeader>
      <HeroRangeCalendar.GridBody>{date => <HeroRangeCalendar.Cell date={date} />}</HeroRangeCalendar.GridBody>
    </HeroRangeCalendar.Grid>
  </div></HeroRangeCalendar>;
}
