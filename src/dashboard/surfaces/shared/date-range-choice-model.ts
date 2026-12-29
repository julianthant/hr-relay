import { useState, type MouseEvent } from "react";
import { formatDay, formatMonthDay } from "../../lib/date-format.js";

export type DateRange = Readonly<{ from: string; to: string }>;
export type FinishedDates = DateRange & Readonly<{ day: string }>;
type DateShortcut = DateRange & Readonly<{ label: string }>;
type DateRangeChoiceInput = Readonly<{
  range: DateRange; today: string; shortcuts: readonly DateShortcut[];
  problemOf: (dates: DateRange, today: string) => string | undefined;
  onRange: (range: DateRange) => void; onShortcut?: (shortcut: DateShortcut) => void;
}>;

const CUSTOM_DATES = "Custom date";
const TYPED_DAY = /^\d{1,4}-\d{2}-\d{2}$/u;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const typedDay = (day: string) => TYPED_DAY.test(day) ? day : "";

export const shiftDay = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export function customDatesProblem(dates: DateRange, today: string): string | undefined {
  const from = typedDay(dates.from);
  const to = typedDay(dates.to);
  if ([from, to].some(day => day !== "" && !ISO_DAY.test(day))) return "Enter a four-digit year";
  if (from > today) return "Start is after today";
  if (to > today) return "End is after today";
  if (from === "" || to === "") return "Choose both dates";
  return undefined;
}

export function datesLabel({ value, shown: { from, to }, range: { max } }: { value: string | undefined; shown: DateRange; range: { max: string } }): string {
  if (value !== CUSTOM_DATES || !ISO_DAY.test(from) || !ISO_DAY.test(to)) return value ?? CUSTOM_DATES;
  const thisYear = [from, to].every(day => day.slice(0, 4) === max.slice(0, 4));
  const name = (day: string) => thisYear ? formatMonthDay(`${day}T00:00:00Z`, "UTC", "short") : formatDay(`${day}T00:00:00Z`, "UTC");
  return from === to ? name(from) : `${name(from)} – ${name(to)}`;
}

export function focusTurnedMonth({ target, detail }: MouseEvent) {
  const button = detail > 0 && target instanceof Element && target.closest('[data-slot="calendar-nav-button"]');
  const grid = button && button.closest(".ds-calendar")?.querySelector('[role="grid"]');
  if (!grid) return;
  const observer = new MutationObserver(() => {
    observer.disconnect();
    if (document.activeElement === button) grid.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
  });
  observer.observe(grid, { attributeFilter: ["aria-label"] });
}

export function useDateRangeChoice({ range: { from, to }, today, shortcuts, problemOf, onRange, onShortcut = onRange }: DateRangeChoiceInput) {
  const [custom, setCustom] = useState<{ draft: DateRange; finished: FinishedDates }>();
  const [seen, setSeen] = useState({ from, to });
  if (seen.from !== from || seen.to !== to) {
    setSeen({ from, to });
    if (custom?.finished.from !== from || custom.finished.to !== to) setCustom(undefined);
  }
  const active = shortcuts.find(shortcut => shortcut.from === from && shortcut.to === to);
  const draft = custom?.draft ?? (active ? undefined : { from, to });
  const finished = custom?.finished ?? { from, to, day: today };
  const choose = (label: string) => {
    const shortcut = shortcuts.find(entry => entry.label === label);
    setCustom(shortcut ? undefined : { draft: { from, to }, finished: { from, to, day: today } });
    if (shortcut) onShortcut(shortcut);
  };
  const edit = (next: DateRange) => setCustom(current => ({ draft: next, finished: current?.finished ?? { from, to, day: today } }));
  const finish = (next: DateRange) => {
    setCustom({ draft: next, finished: { ...next, day: today } });
    if ((next.from !== from || next.to !== to) && problemOf(next, today) === undefined) onRange(next);
  };
  const close = (keep: boolean) => {
    const changed = draft && (draft.from !== from || draft.to !== to);
    if (keep && changed && problemOf(draft, today) === undefined) onRange(draft);
    setCustom(undefined);
  };
  return {
    draft, finished, choose, edit, finish, close, editing: custom !== undefined, shown: { from, to }, range: { max: today },
    value: draft ? CUSTOM_DATES : active?.label,
    options: [...shortcuts.map(({ label }) => ({ value: label, label })), { value: CUSTOM_DATES, label: CUSTOM_DATES }],
  };
}
