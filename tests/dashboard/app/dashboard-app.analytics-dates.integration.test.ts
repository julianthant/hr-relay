// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { analyticsPeriodLabel } from "../../../src/dashboard/surfaces/activity/analytics-model.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { typeFocusedDate } from "../../support/helpers/dashboard/date-keys.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { DEFAULT_DASHBOARD_PROFILE } from "../../support/helpers/dashboard/mock-world/fixture-profile.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { pressMouse, settleFocus } from "../../support/helpers/dashboard/mouse-press.js";
import { chooseRecordDates, typeRecordDate } from "../../support/helpers/dashboard/records-dates.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

const START_DAY = 1;
const END_DAY = 4;

type AnalyticsPage = {
  host: HTMLElement;
  shown: () => { menu: string | undefined; from: string | undefined; to: string | undefined; period: string | null | undefined };
  open: (section: string) => Promise<void>;
  travel: (move: "back" | "forward") => Promise<void>;
  midnight: () => Promise<void>;
};

const lastSevenDays = (from = "2026-12-15", to = "2026-12-21") => ({ menu: "Last 7 days", from: undefined, to: undefined, period: analyticsPeriodLabel({ from, to }) });
const customDates = (from: string, to: string) => {
  const period = analyticsPeriodLabel({ from, to });
  return { menu: `${period} · Custom date Dates`, from, to, period };
};

function client() {
  const profile = DEFAULT_DASHBOARD_PROFILE;
  const serverClock = { ...profile.bootstrap.serverClock, now: IsoInstantSchema.parse("2026-12-22T07:50:00.000Z") };
  const { app } = createFixtureBff({ profile: { ...profile, bootstrap: { ...profile.bootstrap, serverClock } } });
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
}

function analyticsPage(host: HTMLElement, monotonic: { mockReturnValue: (value: number) => unknown }): AnalyticsPage {
  const runs = () => host.querySelector<HTMLElement>('[aria-label="Runs history"]');
  const field = (name: string) => runs()?.querySelector<HTMLInputElement>(`[aria-label="Custom dates"] input[name="${name}"]`)?.value;
  return {
    host,
    shown: () => ({
      menu: runs()?.querySelector<HTMLInputElement>("input:checked")?.value ?? runs()?.querySelector('button[aria-label$=" Dates"]')?.getAttribute("aria-label") ?? undefined,
      from: field("from"),
      to: field("to"),
      period: runs()?.querySelector("[data-analytics-period]")?.textContent,
    }),
    open: async section => {
      const link = host.querySelector<HTMLAnchorElement>(`a[href="?settings=${section}"]`);
      if (!link) throw new Error(`Missing Settings tab ${section}`);
      await act(async () => link.click());
    },
    travel: move => act(async () => {
      const arrived = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
      window.history[move]();
      await arrived;
    }),
    midnight: () => act(async () => {
      monotonic.mockReturnValue(15 * 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
    }),
  };
}

async function withAnalytics(run: (page: AnalyticsPage) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
  const wallStart = Date.now();
  const wall = vi.spyOn(Date, "now").mockImplementation(() => wallStart + performance.now());
  window.history.pushState(null, "", "/?settings=activity");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: client(),
      children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }),
    })));
    await loadLazyPages();
    const page = analyticsPage(host, monotonic);
    await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
    await run(page);
  } finally {
    wall.mockRestore();
    monotonic.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
}

function runsHistory(page: AnalyticsPage) {
  const section = page.host.querySelector<HTMLElement>('[aria-label="Runs history"]');
  if (!section) throw new Error("Missing Runs history");
  return section;
}

async function readFrom18(page: AnalyticsPage) {
  await chooseRecordDates(runsHistory(page), "Custom date");
  expect(page.shown()).toEqual(customDates("2026-12-15", "2026-12-21"));
  await typeRecordDate(runsHistory(page), START_DAY, ["1", "8"]);
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-21")));
}

it("restores each section separately through Back, Forward and a fresh open", () => withAnalytics(async page => {
  const picked = (name: string) => page.host.querySelector<HTMLInputElement>(`[aria-label="${name}"] input:checked`)?.value;
  const shownPeriod = (name: string) => page.host.querySelector(`[aria-label="${name}"] [data-analytics-period]`)?.textContent;
  const workflows = page.host.querySelector<HTMLInputElement>('[aria-label="Workflows"] input[value="Last 30 days"]');
  if (!workflows) throw new Error("Missing Workflows month");
  await act(async () => workflows.click());
  expect(picked("Workflows")).toBe("Last 30 days");
  expect(picked("Assistant")).toBe("Last 7 days");
  await readFrom18(page);
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
  expect(picked("Workflows")).toBe("Last 30 days");
  await page.travel("back");
  await vi.waitFor(() => expect(picked("Workflows")).toBe("Last 7 days"));
  await vi.waitFor(() => expect(shownPeriod("Workflows")).toBe("Dec 15 – 21, 2026"));
  await page.travel("forward");
  await vi.waitFor(() => expect(picked("Workflows")).toBe("Last 30 days"));
  await vi.waitFor(() => expect(shownPeriod("Workflows")).toBe("Nov 22 – Dec 21, 2026"));
  expect(shownPeriod("Assistant")).toBe("Dec 15 – 21, 2026");
  expect(page.shown()).toEqual(lastSevenDays());
  await page.open("spreadsheets");
  await vi.waitFor(() => expect(page.shown().menu).toBeUndefined());
  await page.open("activity");
  await vi.waitFor(() => expect(picked("Workflows")).toBe("Last 7 days"));
}));

it("shows the period of the report in the Dates menu after each Back and Forward", () => withAnalytics(async page => {
  await readFrom18(page);
  await typeRecordDate(runsHistory(page), END_DAY, ["1", "9"]);
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-19")));
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-21")));
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
  await page.travel("forward");
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-21")));
  await page.travel("forward");
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-19")));
}));

it("drops a typed date that was never read when Back changes the period", () => withAnalytics(async page => {
  await readFrom18(page);
  await typeRecordDate(runsHistory(page), END_DAY, ["2", "5"]);
  expect(page.shown()).toMatchObject({ to: "2026-12-25", period: analyticsPeriodLabel({ from: "2026-12-18", to: "2026-12-21" }) });
  expect(page.host.textContent).toContain("End is after today");
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
  expect(page.host.textContent).not.toContain("End is after today");
}));

it("returns to Last 7 days when Analytics is chosen again", () => withAnalytics(async page => {
  await readFrom18(page);
  await page.open("activity");
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
}));

it("starts on Last 7 days from another Settings page and shows the earlier dates after Back", () => withAnalytics(async page => {
  await readFrom18(page);
  await page.open("spreadsheets");
  await vi.waitFor(() => expect(page.shown().menu).toBeUndefined());
  await page.open("activity");
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays()));
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown().menu).toBeUndefined());
  await page.travel("back");
  await vi.waitFor(() => expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-21")));
}));

it("follows Last 7 days over midnight while Custom date is open", () => withAnalytics(async page => {
  await chooseRecordDates(runsHistory(page), "Custom date");
  expect(page.shown()).toEqual(customDates("2026-12-15", "2026-12-21"));
  await page.midnight();
  await vi.waitFor(() => expect(page.shown()).toEqual(lastSevenDays("2026-12-16", "2026-12-22")));
}));

it("keeps chosen dates over midnight", () => withAnalytics(async page => {
  await readFrom18(page);
  await page.midnight();
  expect(page.shown()).toEqual(customDates("2026-12-18", "2026-12-21"));
}));

function calendarArrow(label: string) {
  const arrow = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!arrow) throw new Error(`Missing calendar button ${label}`);
  return arrow;
}

const focusedDay = (day: string) => document.activeElement?.matches(`[role="grid"] [aria-label*="${day}, 2026"]`);

it.each([
  { arrow: "Previous month", field: "Start", button: 0, before: [], turned: "November 15", day: "October 15", after: "October 16" },
  { arrow: "Next month", field: "End", button: 1, before: ["Previous month"], turned: "November 21", day: "November 21", after: "November 22" },
])("moves the focus to the days when the mouse presses $arrow in the Analytics $field calendar", ({ button, before, arrow, turned, day, after }) =>
  withAnalytics(async page => {
    await chooseRecordDates(runsHistory(page), "Custom date");
    const trigger = page.host.querySelectorAll<HTMLElement>('[role="group"][aria-label="Custom dates"] button')[button];
    if (!trigger) throw new Error("Missing calendar trigger");
    await pressMouse(trigger);
    expect(calendarArrow("Next month").disabled).toBe(true);
    const previous = calendarArrow("Previous month");
    await act(async () => previous.focus());
    await act(async () => previous.click());
    await settleFocus();
    expect(document.querySelector(`[role="grid"] [tabindex="0"][aria-label*="${turned}, 2026"]`) !== null).toBe(true);
    expect(document.activeElement === previous).toBe(true);
    for (const label of [...before, arrow]) await pressMouse(calendarArrow(label));
    expect(focusedDay(day)).toBe(true);
    await typeFocusedDate(["ArrowRight"]);
    expect(focusedDay(after)).toBe(true);
    await typeFocusedDate(["Escape"]);
    await settleFocus();
    expect(document.querySelector('[role="grid"]') === null).toBe(true);
    expect(document.activeElement === trigger).toBe(true);
    expect(page.shown()).toEqual(customDates("2026-12-15", "2026-12-21"));
  }));
