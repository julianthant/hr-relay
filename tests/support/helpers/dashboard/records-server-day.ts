import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { createServedClock, ServedClockContext, type ServedClock } from "../../../../src/dashboard/state/served-clock.js";
import { DailyRecords } from "../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import type { DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";
import { dailyRecordsFixture, futureRecords } from "../../fixtures/dashboard/daily-records-fixture.js";
import { sheetsStoryServer } from "../../fixtures/dashboard/spreadsheets-story-fixtures.js";
import { chooseRecordDates } from "./records-dates.js";

export const recordDateValue = (host: HTMLElement, field: "from" | "to") => host.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.value;

export const datesStatus = (host: HTMLElement) => host.querySelector('[data-records-line] > [role="status"]:not(.sr-only)')?.textContent;

export const alertText = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent;

export function stubRecordsDom(scrolled: (label: string | null, options?: boolean | ScrollIntoViewOptions) => void = () => undefined) {
  Element.prototype.scrollIntoView = function scrollIntoView(options) {
    if (this.matches("section")) scrolled(this.getAttribute("aria-label"), options);
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

type ServerDayPage = {
  host: HTMLElement; reads: () => string[]; server: (day: string, broken?: boolean) => void; press: () => Promise<void>; hold: () => () => Promise<void>; midnight: (day: string) => Promise<void>;
};

function movableClock(instant: string) {
  const served = createServedClock(instant);
  const ticks = new Set<() => void>();
  let moved: string | undefined;
  const clock: ServedClock = {
    now: () => moved ?? served.now(),
    current: () => moved ?? served.current(),
    subscribe: tick => {
      ticks.add(tick);
      const stop = served.subscribe(tick);
      return () => {
        ticks.delete(tick);
        stop();
      };
    },
  };
  const move = (next: string) => {
    moved = next;
    for (const tick of ticks) tick();
  };
  return { clock, move };
}

export async function withServerDay(clockDay: string, firstServerDay: string, run: (page: ServerDayPage) => Promise<void>, setup: () => void = stubRecordsDom) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  let serverDay = firstServerDay;
  let failing = false;
  let answered = Promise.resolve();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => {
    await answered;
    if (query.to > serverDay) throw futureRecords(serverDay);
    if (failing && query.to === serverDay) throw new Error("read failed");
    const fixture = dailyRecordsFixture(query);
    return { ...fixture, coverage: { ...fixture.coverage, firstDay: "2026-12-01" }, today: serverDay };
  });
  const { clock, move } = movableClock(`${clockDay}T20:00:00Z`);
  setup();
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: { ...client, dailyRecords },
      children: createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(DailyRecords))),
    })));
    await run({
      host,
      reads: () => dailyRecords.mock.calls.map(([query]) => `${query.from}..${query.to}`),
      server: (day, broken = false) => {
        serverDay = day;
        failing = broken;
      },
      press: () => chooseRecordDates(host, "Today"),
      hold: () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        answered = promise;
        return () => act(async () => resolve());
      },
      midnight: day => act(async () => move(`${day}T08:00:01Z`)),
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}
