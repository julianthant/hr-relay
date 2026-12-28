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
import { ACTIVITY_SAMPLE_RANGE } from "../../support/fixtures/dashboard/activity-sample.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { DEFAULT_DASHBOARD_PROFILE } from "../../support/helpers/dashboard/mock-world/fixture-profile.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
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

async function withAnalytics(run: (page: AnalyticsPage) => Promise<void>, range?: typeof ACTIVITY_SAMPLE_RANGE) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
  const wallStart = Date.now();
  const wall = vi.spyOn(Date, "now").mockImplementation(() => wallStart + performance.now());
  const query = range ? `&activity=${range.from}..${range.to}` : "";
  window.history.pushState(null, "", `/?settings=activity${query}`);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: client(),
      children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }),
    })));
    await loadLazyPages();
    const page = analyticsPage(host, monotonic);
    const initial = range ? customDates(range.from, range.to) : lastSevenDays();
    await vi.waitFor(() => expect(page.shown()).toEqual(initial));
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

async function pressChartKey(key: string, options: KeyboardEventInit = {}, handled = false) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
  if (handled) event.preventDefault();
  await act(async () => { document.activeElement?.dispatchEvent(event); });
  return event.defaultPrevented;
}

it("restores Analytics totals on the first Escape and leaves Settings on the second", () => withAnalytics(async page => {
  const cells = page.host.querySelectorAll<HTMLElement>('section[aria-label="Runs"] [role="gridcell"]');
  const runs = () => page.host.querySelector(".analytics-legend dd")?.textContent;
  expect(runs()).toBe("41");
  await act(async () => cells[0].focus());
  expect(await pressChartKey("ArrowRight")).toBe(true);
  expect(cells[1].matches(":focus")).toBe(true);
  expect(page.shown().period).toBe("Sep 21, 2026");
  expect(runs()).toBe("5");
  expect(await pressChartKey("Escape", { isComposing: true })).toBe(false);
  expect(runs()).toBe("5");
  await pressChartKey("Escape", {}, true);
  expect(runs()).toBe("5");
  expect(await pressChartKey("Escape")).toBe(true);
  expect(page.shown().period).toBe("Sep 20 – 26, 2026");
  expect(runs()).toBe("41");
  expect(cells[1].matches(":focus")).toBe(true);
  expect(await pressChartKey("Escape")).toBe(true);
  await vi.waitFor(() => expect(new URLSearchParams(window.location.search).has("settings")).toBe(false));
  expect(page.host.querySelector("#dashboard-settings-content") === null).toBe(true);
}, ACTIVITY_SAMPLE_RANGE));

it("keeps the focused period drill when the pointer crosses a Runs bar after Tab", () => withAnalytics(async page => {
  const cells = page.host.querySelectorAll<HTMLElement>('section[aria-label="Runs"] [role="gridcell"]');
  const drills = () => [...page.host.querySelectorAll<HTMLButtonElement>(".analytics-legend button")];
  const before = drills();
  expect(before.map(button => button.getAttribute("aria-label"))).toEqual(["Open failed runs", "Open needs attention runs"]);
  await act(async () => cells[0].focus());
  expect(before.every(button => button.isConnected && button.disabled)).toBe(true);
  expect(await pressChartKey("Tab")).toBe(false);
  expect(drills().length).toBe(2);
  expect(before.every((button, index) => button === drills()[index] && !button.disabled)).toBe(true);
  const drill = page.host.querySelector<HTMLButtonElement>(".analytics-legend button");
  if (!drill) throw new Error("Missing period drill after Tab");
  expect(drill.getAttribute("aria-label")).toBe("Open failed runs");
  await act(async () => drill.focus());
  const pointer = (type: string) => act(async () => {
    cells[1].dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  });
  await pointer("pointerover");
  expect(drill.matches(":focus")).toBe(true);
  expect(drill.textContent).toBe("2");
  expect(page.shown().period).toBe("Sep 20 – 26, 2026");
  await pointer("pointerout");
  expect(drill.matches(":focus")).toBe(true);
  await act(async () => drill.blur());
  await pointer("pointerover");
  expect(page.shown().period).toBe("Sep 21, 2026");
  expect(page.host.querySelectorAll(".analytics-legend button:enabled").length).toBe(0);
  expect(before.every(button => button.isConnected && button.disabled)).toBe(true);
}, ACTIVITY_SAMPLE_RANGE));

it("restores each period through history and rolls only the implicit week over midnight", () => withAnalytics(async page => {
  const part = (name: string) => {
    const section = page.host.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
    if (!section) throw new Error(`Missing ${name}`);
    return section;
  };
  const pick = async (section: string, days: number) => {
    const radio = part(section).querySelector<HTMLInputElement>(`input[value="Last ${days} days"]`);
    if (!radio) throw new Error("Missing period");
    await act(async () => radio.click());
  };
  const dates = () => ["Runs history", "Workflows", "Assistant"].map(name => part(name).querySelector("[data-analytics-period]")?.textContent);
  await pick("Workflows", 30);
  await pick("Workflows", 7);
  await chooseRecordDates(part("Assistant"), "Last 90 days");
  expect(dates()).toEqual(["Dec 15 – 21, 2026", "Dec 15 – 21, 2026", "Sep 23 – Dec 21, 2026"]);
  expect(part("Assistant").querySelector("input:checked") === null).toBe(true);
  await page.travel("back");
  await vi.waitFor(() => expect(dates()).toEqual(Array(3).fill("Dec 15 – 21, 2026")));
  await page.travel("back");
  await vi.waitFor(() => expect(dates()[1]).toBe("Nov 22 – Dec 21, 2026"));
  await page.travel("forward");
  await page.travel("forward");
  await page.midnight();
  await vi.waitFor(() => expect(dates()).toEqual(["Dec 16 – 22, 2026", "Dec 15 – 21, 2026", "Sep 23 – Dec 21, 2026"]));
  await page.open("activity");
  await vi.waitFor(() => expect(dates()).toEqual(Array(3).fill("Dec 16 – 22, 2026")));
}));
