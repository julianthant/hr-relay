import { Calendar as HeroCalendar, RangeCalendar as HeroRangeCalendar } from "@heroui/react";
import type { CalendarDate } from "@internationalized/date";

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
      <HeroCalendar.GridHeader>{day => <HeroCalendar.HeaderCell>{day}</HeroCalendar.HeaderCell>}</HeroCalendar.GridHeader>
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
  return <HeroRangeCalendar aria-label={label} className="ds-calendar ds-range-calendar"
    autoFocus
    visibleDuration={{ months: 2 }} pageBehavior="single" value={value} onChange={onChange}
    defaultFocusedValue={focusedValue} minValue={minValue} maxValue={maxValue} isDisabled={disabled}>
    <div className="mx-auto flex w-max gap-8">{[0, 1].map(offset => <div className="w-64" key={offset}>
      <HeroRangeCalendar.Header>
        {offset === 0 ? <HeroRangeCalendar.NavButton slot="previous" aria-label="Previous month" /> : <div className="size-6" aria-hidden />}
        <HeroRangeCalendar.Heading className="flex-none" offset={{ months: offset }} />
        {offset === 1 ? <HeroRangeCalendar.NavButton slot="next" aria-label="Next month" /> : <div className="size-6" aria-hidden />}
      </HeroRangeCalendar.Header>
      <HeroRangeCalendar.Grid offset={{ months: offset }}>
        <HeroRangeCalendar.GridHeader>{day => <HeroRangeCalendar.HeaderCell>{day}</HeroRangeCalendar.HeaderCell>}</HeroRangeCalendar.GridHeader>
        <HeroRangeCalendar.GridBody>{date => <HeroRangeCalendar.Cell date={date} />}</HeroRangeCalendar.GridBody>
      </HeroRangeCalendar.Grid>
    </div>)}</div>
  </HeroRangeCalendar>;
}
