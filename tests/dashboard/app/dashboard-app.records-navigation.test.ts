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
import type { DailyRecordsQuery } from "../../../src/models/dashboard/daily-records.js";
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_RUN, RECORD_WORKFLOW, RECORDS_UNREADABLE } from "../../support/fixtures/dashboard/daily-records-fixture.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { MeasurementFreeResizeObserver } from "../../support/helpers/settings-storage-doctor-fixtures.js";

const selection = { month: "2026-11", from: "2026-11-19", to: "2026-11-21", workflow: RECORD_WORKFLOW };
const params = () => new URLSearchParams(window.location.search);
const view = () => parseViewRoute(params().get("view"));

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

it.each([
  { spreadsheet: 12 },
  { spreadsheetsView: "records", dailyRecords: { ...selection, from: "invalid" } },
  { spreadsheetsView: "unknown", dailyRecords: selection },
  { spreadsheetsView: "records", dailyRecords: { ...selection, selectionDigest: RECORD_DIGEST } },
])("uses the same invalid-link screen for References and Records state %#", async coordinates => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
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
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledWith(selection, expect.any(AbortSignal)));
    await clickButton(host, "Next page");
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
    expect(params().get("view")).not.toContain(RECORD_DIGEST);
    expect(window.location.search).not.toContain("Synthetic");
    await clickButton(host, "Open Logs");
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

it("keeps the default Records dates when first opening Logs", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records" }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalled());
    const defaultQuery = dailyRecords.mock.lastCall?.[0];
    expect(defaultQuery?.from).toBe(defaultQuery?.to);
    await clickButton(host, "Open Logs");
    expect(params().get("run")).toBe(RECORD_RUN);
    expect(view()?.dailyRecords).toEqual(defaultQuery);
    await act(async () => {
      const returned = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
      window.history.back();
      await returned;
    });
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(2));
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(defaultQuery);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("uses the run footer ID and workflow label on an unreadable first read", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const dailyRecords = vi.fn(async () => {
    throw RECORDS_UNREADABLE;
  });
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountSpreadsheets({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    const alert = () => host.querySelector('[aria-label="Daily records"] [role="alert"]')?.textContent;
    const short = runDisplayId(RECORD_RUN, "pl");
    await vi.waitFor(() => expect(alert()).toContain(`run ${short} (Person Lookup)`));
    expect(alert()).not.toContain(RECORD_RUN);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});
