import { Suspense, type ComponentType } from "react";
import { preloadable } from "../../lib/preloadable.js";

type Date = typeof import("./primitives-date.js");

/** The date primitives pull in the calendar libraries; they load after the first screen and wait on first use. */
function lazyDate<Props extends object>(load: (module: Date) => ComponentType<Props>) {
  const date = preloadable<Props>(() => import("./primitives-date.js").then(load));
  const Shown = date.Component;
  requestIdleCallback(() => { date.preload().catch(() => undefined); });
  return (props: Props) => <Suspense fallback={null}><Shown {...props} /></Suspense>;
}

export const Calendar = lazyDate<Parameters<Date["Calendar"]>[0]>(module => module.Calendar);
export const DateInput = lazyDate<Parameters<Date["DateInput"]>[0]>(module => module.DateInput);
export const DateRangeInput = lazyDate<Parameters<Date["DateRangeInput"]>[0]>(module => module.DateRangeInput);
export const RangeCalendar = lazyDate<Parameters<Date["RangeCalendar"]>[0]>(module => module.RangeCalendar);
