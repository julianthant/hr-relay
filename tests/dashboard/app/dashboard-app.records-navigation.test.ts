// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { parseViewRoute } from "../../../src/dashboard/app/navigation/view-route-model.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { runDisplayId } from "../../../src/dashboard/surfaces/shared/status/run-display-model.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import type { DailyRecordsQuery } from "../../../src/models/dashboard/daily-records.js";
import { dailyRecordsFixture, RECORDS_FUTURE, RECORD_DIGEST, RECORD_RUN, RECORD_WORKFLOW, RECORDS_UNREADABLE } from "../../support/fixtures/dashboard/daily-records-fixture.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { DEFAULT_DASHBOARD_PROFILE } from "../../support/helpers/dashboard/mock-world/fixture-profile.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

const selection = { month: "2026-11", from: "2026-11-19", to: "2026-11-21", workflow: RECORD_WORKFLOW };
const params = () => new URLSearchParams(window.location.search);
const view = () => parseViewRoute(params().get("view"));

function recordsTransport() {
  const profile = DEFAULT_DASHBOARD_PROFILE;
  const serverClock = { ...profile.bootstrap.serverClock, now: IsoInstantSchema.parse("2026-12-22T07:50:00.000Z") };
  const { app } = createFixtureBff({ profile: { ...profile, bootstrap: { ...profile.bootstrap, serverClock } } });
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
}

const datesTrigger = (host: HTMLElement) => host.querySelector<HTMLElement>('[aria-label^="Dates:"]');

async function openDates(host: HTMLElement) {
  const trigger = datesTrigger(host);
  if (!trigger) throw new Error("Missing dates");
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
}

async function chooseDay(label: string) {
  const day = document.querySelector<HTMLElement>(`[role="button"][aria-label*="${label}, 2026"]`);
  if (!day) throw new Error(`Missing day ${label}`);
  await act(async () => day.click());
}

async function turnMonth(label: "Previous month" | "Next month") {
  const control = document.querySelector<HTMLElement>(`[role="dialog"] [aria-label="${label}"]`);
  if (!control) throw new Error(`Missing ${label}`);
  await act(async () => control.click());
}

const coveredSinceOctober = (query: DailyRecordsQuery) => ({ ...dailyRecordsFixture(query), coverage: { firstDay: "2026-10-01", lastDay: "2026-12-21" } });

async function editInput(input: HTMLInputElement | null, value: string) {
  if (!input) throw new Error("Missing input");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function travel(move: () => void) {
  await act(async () => {
    const arrived = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    move();
    await arrived;
  });
}

async function clickButton(host: ParentNode, label: string) {
  const control = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label);
  if (!control) throw new Error(`Missing button ${label}`);
  await act(async () => control.click());
}

async function mountSpreadsheets(coordinates: object, client: ReturnType<typeof createDashboardClient>, host: HTMLElement) {
  const query = new URLSearchParams({ day: FIXTURE_DAY_WIRE.day, settings: "spreadsheets", view: JSON.stringify(coordinates) });
  window.history.replaceState(null, "", `/?${query}`);
  const root = createRoot(host);
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }),
  })));
  await loadLazyPages();
  return root;
}

async function openFirstRecordLogs(host: ParentNode) {
  const evidence = host.querySelector<HTMLButtonElement>('button[aria-label^="Show evidence"]');
  if (!evidence) throw new Error("Missing record evidence button");
  await act(async () => evidence.click());
  await clickButton(host, "Open Logs");
}

it.each([
  { spreadsheet: 12 },
  { spreadsheetsView: "records", dailyRecords: { ...selection, from: "invalid" } },
  { spreadsheetsView: "records", dailyRecords: { ...selection, month: "2026-08" } },
  { spreadsheetsView: "unknown", dailyRecords: selection },
  { spreadsheetsView: "records", dailyRecords: { ...selection, selectionDigest: RECORD_DIGEST } },
])("uses the same invalid-link screen for References and Records state %#", async coordinates => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets(coordinates, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("Invalid navigation link"));
    await clickButton(host, "Open dashboard");
    expect(params().has("view")).toBe(false);
    expect(dailyRecords).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("returns from Logs to the same Records filters with a fresh first page", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledWith(selection, expect.any(AbortSignal)));
    await clickButton(host, "Next");
    expect(dailyRecords.mock.lastCall?.[0]).toEqual({ ...selection, offset: 100, selectionDigest: RECORD_DIGEST });
    expect(view()?.dailyRecords).toEqual(selection);
    const picker = host.querySelector<HTMLButtonElement>('[aria-label="All results Result"]');
    if (!picker) throw new Error("Missing Result picker");
    await act(async () => picker.click());
    const outcome = document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Failed"]');
    if (!outcome) throw new Error("Missing Failed result");
    await act(async () => outcome.click());
    const saved = { ...selection, outcome: "failed" };
    expect(view()).toMatchObject({ spreadsheetsView: "records", dailyRecords: saved });
    expect(dailyRecords).toHaveBeenCalledTimes(3);
    expect(params().get("view")).not.toContain(RECORD_DIGEST);
    expect(window.location.search).not.toContain("Synthetic");
    await openFirstRecordLogs(host);
    expect(params().get("run")).toBe(RECORD_RUN);
    const returnToRecords = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    await act(async () => {
      window.history.back();
      await returnToRecords;
    });
    await vi.waitFor(() => expect(params().get("settings")).toBe("spreadsheets"));
    expect(view()?.spreadsheetsView).toBe("records");
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(saved);
    expect(host.querySelector('[aria-label="Failed Result"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it.each(["references", "records"] as const)("keeps default Records dates after opening from %s and visiting Logs", async spreadsheetsView => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  window.history.pushState(null, "", "/");
  const historyLength = window.history.length;
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
  const root = await mountSpreadsheets({ spreadsheetsView }, { ...transport, dailyRecords }, host);
  try {
    if (spreadsheetsView === "references") {
      const records = host.querySelector<HTMLInputElement>('input[type="radio"][value="records"]');
      if (!records) throw new Error("Missing Records view switch");
      await act(async () => records.click());
    }
    const recordsHistoryLength = historyLength + Number(spreadsheetsView === "references");
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalled());
    const defaultQuery = dailyRecords.mock.lastCall?.[0];
    expect(defaultQuery).toEqual({ month: "2026-12", from: "2026-12-21", to: "2026-12-21" });
    expect(window.history.length).toBe(recordsHistoryLength);
    expect.soft(view()?.dailyRecords).toEqual(defaultQuery);
    await act(async () => {
      monotonic.mockReturnValue(15 * 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await openFirstRecordLogs(host);
    expect(params().get("run")).toBe(RECORD_RUN);
    expect(window.history.length).toBe(recordsHistoryLength + 1);
    expect(view()?.dailyRecords).toEqual(defaultQuery);
    await act(async () => {
      const returned = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
      window.history.back();
      await returned;
    });
    expect.soft(view()?.dailyRecords).toEqual(defaultQuery);
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(2));
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(defaultQuery);
    if (spreadsheetsView === "references") {
      await travel(() => window.history.back());
      await vi.waitFor(() => expect(view()?.spreadsheetsView).toBe("references"));
      await travel(() => window.history.forward());
      await vi.waitFor(() => expect(view()?.spreadsheetsView).toBe("records"));
      expect(view()?.dailyRecords).toEqual(defaultQuery);
      await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(3));
      expect(dailyRecords.mock.lastCall?.[0]).toEqual(defaultQuery);
    }
  } finally {
    monotonic.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("uses the run footer ID and workflow label on an unreadable first read", async () => {
  const transport = recordsTransport();
  const response = Promise.withResolvers<never>();
  const dailyRecords = vi.fn(() => response.promise);
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    const alert = () => host.querySelector('[aria-label="Daily records"] [role="alert"]')?.textContent;
    const picker = () => host.querySelector('[aria-label="Person Lookup Workflow"]');
    expect(host.querySelector('[aria-label="Loading records"]')).toBeTruthy();
    expect.soft(picker()).toBeTruthy();
    await act(async () => response.reject(RECORDS_UNREADABLE));
    const short = runDisplayId(RECORD_RUN, "pl");
    await vi.waitFor(() => expect(alert()).toContain(`run ${short} (Person Lookup)`));
    expect(alert()).not.toContain(RECORD_RUN);
    expect(picker()).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("keeps a pending download, the second page and a date draft when Settings search changes", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => coveredSinceOctober(query));
  const download = Promise.withResolvers<{ filename: string; mediaType: string; bytes: ArrayBuffer }>();
  const exportDailyRecords = vi.fn(() => download.promise);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:fixture", revokeObjectURL: () => undefined }));
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords, exportDailyRecords }, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("1–100 of 101"));
    await clickButton(host, "Next");
    await vi.waitFor(() => expect(host.textContent).toContain("101–101 of 101"));
    await clickButton(host, "Export");
    await act(async () => document.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]')?.click());
    expect(host.textContent).toContain("Preparing download…");
    const previous = [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === "Previous");
    expect(previous?.getAttribute("aria-disabled")).toBe("true");
    await clickButton(host, "Previous");
    const search = host.querySelector<HTMLInputElement>('[aria-label="Search settings"]');
    await editInput(search, "display");
    expect(view()?.settingsQuery).toBe("display");
    expect.soft(dailyRecords).toHaveBeenCalledTimes(2);
    expect.soft(host.textContent).toContain("101–101 of 101");
    await act(async () => download.resolve({ filename: "daily-records.xlsx", bytes: new ArrayBuffer(1), mediaType: "application/octet-stream" }));
    expect.soft(click).toHaveBeenCalledTimes(1);
    await openDates(host);
    await turnMonth("Previous month");
    await chooseDay("October 19");
    await turnMonth("Next month");
    await chooseDay("November 21");
    await editInput(search, "date");
    expect(view()?.settingsQuery).toBe("date");
    expect(datesTrigger(host)?.textContent).toBe("Oct 19 – Nov 21, 2026");
    expect(host.textContent).toContain("Select up to 31 consecutive days in order.");
    expect(dailyRecords).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    click.mockRestore();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it.each(["linked", "chosen"] as const)("explains a %s future Records date without offering Retry", async input => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => {
    if (query.to > "2026-12-21") throw RECORDS_FUTURE;
    return dailyRecordsFixture(query);
  });
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const dailySelection = input === "linked" ? { ...selection, month: "2026-12", from: "2026-12-21", to: "2026-12-22" }
    : { ...selection, month: "2026-12", from: "2026-12-21", to: "2026-12-21" };
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: dailySelection }, { ...transport, dailyRecords }, host);
  try {
    if (input === "chosen") {
      await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
      await act(async () => {
        monotonic.mockReturnValue(15 * 60_000);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await openDates(host);
      await chooseDay("December 21");
      await chooseDay("December 22");
    }
    const alert = () => host.querySelector('[aria-label="Daily records"] [role="alert"]');
    await vi.waitFor(() => expect(alert()?.textContent).toBe("Choose dates through today (Pacific)."));
    expect(alert()?.querySelector("button")).toBeNull();
    expect(dailyRecords).toHaveBeenCalledTimes(input === "linked" ? 1 : 2);
    await openDates(host);
    await act(async () => [...document.querySelectorAll<HTMLElement>("button:not([aria-label])")].find(button => button.textContent === "Today")?.click());
    await vi.waitFor(() => expect(dailyRecords.mock.lastCall?.[0]).toMatchObject({ from: "2026-12-21", to: "2026-12-21" }));
    expect(alert()).toBeNull();
  } finally {
    monotonic.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it.each([
  ["later start", "November 20", "November 21", "from"], ["earlier end", "November 19", "November 20", "to"],
] as const)("keeps a range chosen with a %s and reads it once", async (_label, first, last, field) => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => coveredSinceOctober(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
    await openDates(host);
    await chooseDay(first);
    await chooseDay(last);
    const changed = { ...selection, [field]: "2026-11-20" };
    await vi.waitFor(() => expect(view()?.dailyRecords).toEqual(changed));
    expect(dailyRecords).toHaveBeenCalledTimes(2);
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(changed);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("starts from today's dates when Records is opened again from References", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
    for (const value of ["references", "records"]) {
      const radio = host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`);
      if (!radio) throw new Error(`Missing ${value} view switch`);
      await act(async () => radio.click());
    }
    const today = { month: "2026-12", from: "2026-12-21", to: "2026-12-21" };
    await vi.waitFor(() => expect(view()?.dailyRecords).toEqual(today));
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(today);
    expect(dailyRecords).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});
