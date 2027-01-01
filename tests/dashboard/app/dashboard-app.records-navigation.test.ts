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
import { chooseRecordDates, chooseRecordFieldDay, typeRecordDate } from "../../support/helpers/dashboard/records-dates.js";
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

async function openTab(host: ParentNode, section: string) {
  const link = host.querySelector<HTMLAnchorElement>(`a[href="?settings=${section}"]`);
  if (!link) throw new Error(`Missing Settings tab ${section}`);
  await act(async () => link.click());
}

async function mountRecords(coordinates: object, client: ReturnType<typeof createDashboardClient>, host: HTMLElement, settings = "records") {
  const query = new URLSearchParams({ day: FIXTURE_DAY_WIRE.day, settings, view: JSON.stringify(coordinates) });
  window.history.replaceState(null, "", `/?${query}`);
  const root = createRoot(host);
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") }),
  })));
  await loadLazyPages();
  return root;
}

async function openFirstRecordRun(host: ParentNode) {
  const evidence = host.querySelector<HTMLButtonElement>('button[aria-label^="Show evidence"]');
  if (!evidence) throw new Error("Missing record evidence button");
  await act(async () => evidence.click());
  await clickButton(host, "Open run");
}

it.each([
  { spreadsheet: 12 },
  { dailyRecords: { ...selection, from: "invalid" } },
  { dailyRecords: { ...selection, month: "2026-08" } },
  { dailyRecords: { ...selection, selectionDigest: RECORD_DIGEST } },
])("uses the invalid-link screen for Records state %#", async coordinates => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords(coordinates, { ...transport, dailyRecords }, host);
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

it("opens Spreadsheets from a remembered link to its former Records view", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords({ spreadsheetsView: "records", dailyRecords: selection }, { ...transport, dailyRecords }, host, "spreadsheets");
  try {
    await vi.waitFor(() => expect(host.querySelector('section[aria-label="Spreadsheets"]')).toBeTruthy());
    expect(host.textContent).not.toContain("Invalid navigation link");
    expect(dailyRecords).not.toHaveBeenCalled();
    await openTab(host, "records");
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalled());
    expect(dailyRecords.mock.calls[0]?.[0]).toEqual({ month: "2026-12", from: "2026-12-21", to: "2026-12-21" });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("returns from an opened run to the same Records filters with a fresh first page", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords({ dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledWith(selection, expect.any(AbortSignal)));
    await clickButton(host, "Next");
    expect(dailyRecords.mock.lastCall?.[0]).toEqual({ ...selection, offset: 100, selectionDigest: RECORD_DIGEST });
    expect(view()?.dailyRecords).toEqual(selection);
    const picker = host.querySelector<HTMLButtonElement>('[aria-label="All results Result"]');
    if (!picker) throw new Error("Missing Result picker");
    await act(async () => picker.click());
    const outcome = document.querySelector<HTMLElement>('[role="menuitemcheckbox"][aria-label="Failed"]');
    if (!outcome) throw new Error("Missing Failed result");
    await act(async () => outcome.click());
    await act(async () => picker.click());
    const saved = { ...selection, outcome: "failed" };
    expect(view()).toMatchObject({ dailyRecords: saved });
    expect(params().get("settings")).toBe("records");
    expect(dailyRecords).toHaveBeenCalledTimes(3);
    expect(params().get("view")).not.toContain(RECORD_DIGEST);
    expect(window.location.search).not.toContain("Synthetic");
    await openFirstRecordRun(host);
    expect(params().get("run")).toBe(RECORD_RUN);
    const returnToRecords = new Promise<void>(resolve => window.addEventListener("popstate", () => resolve(), { once: true }));
    await act(async () => {
      window.history.back();
      await returnToRecords;
    });
    await vi.waitFor(() => expect(params().get("settings")).toBe("records"));
    expect(view()?.dailyRecords).toEqual(saved);
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(saved);
    expect(host.querySelector('[aria-label="Failed Result"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("restores grouped Records filters and normalized newest-first order on a fresh first page after Back", async () => {
  const { workflow, ...dates } = selection;
  const linked = { ...dates, workflowIds: ["separations", workflow], outcomes: ["failed", "completed"], sort: "time-desc" };
  const saved = { ...dates, workflowIds: [workflow, "separations"], outcomes: ["completed", "failed"] };
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords({ dailyRecords: linked }, { ...recordsTransport(), dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(host.textContent).toContain("1–100 of 101"));
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(saved);
    await clickButton(host, "Next");
    expect(dailyRecords.mock.lastCall?.[0]).toEqual({ ...saved, offset: 100, selectionDigest: RECORD_DIGEST });
    expect(host.textContent).toContain("101–101 of 101");
    await openFirstRecordRun(host);
    expect(params().get("run")).toBe(RECORD_RUN);
    await travel(() => window.history.back());
    await vi.waitFor(() => expect(host.textContent).toContain("1–100 of 101"));
    expect(params().get("settings")).toBe("records");
    expect(view()?.dailyRecords).toEqual(saved);
    expect(dailyRecords).toHaveBeenCalledTimes(3);
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(saved);
    expect(params().get("view")).not.toContain(RECORD_DIGEST);
    expect(host.querySelector('[aria-label="2 workflows Workflow"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="2 results Result"]')).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it.each(["spreadsheets", "records"] as const)("keeps default Records dates after opening from %s and opening a run", async opened => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  window.history.pushState(null, "", "/");
  const historyLength = window.history.length;
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
  const wallStart = Date.now();
  const wall = vi.spyOn(Date, "now").mockImplementation(() => wallStart + performance.now());
  const root = await mountRecords({}, { ...transport, dailyRecords }, host, opened);
  try {
    if (opened === "spreadsheets") {
      expect(host.querySelector('input[type="radio"][value="records"]')).toBeNull();
      await openTab(host, "records");
    }
    const recordsHistoryLength = historyLength + Number(opened === "spreadsheets");
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalled());
    const defaultQuery = dailyRecords.mock.lastCall?.[0];
    expect(defaultQuery).toEqual({ month: "2026-12", from: "2026-12-21", to: "2026-12-21" });
    expect(window.history.length).toBe(recordsHistoryLength);
    expect.soft(view()?.dailyRecords).toEqual(defaultQuery);
    await act(async () => {
      monotonic.mockReturnValue(15 * 60_000);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await openFirstRecordRun(host);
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
    if (opened === "spreadsheets") {
      await travel(() => window.history.back());
      await vi.waitFor(() => expect(params().get("settings")).toBe("spreadsheets"));
      await travel(() => window.history.forward());
      await vi.waitFor(() => expect(params().get("settings")).toBe("records"));
      expect(view()?.dailyRecords).toEqual(defaultQuery);
      await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(3));
      expect(dailyRecords.mock.lastCall?.[0]).toEqual(defaultQuery);
    }
  } finally {
    wall.mockRestore();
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
  const root = await mountRecords({ dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    const alert = () => host.querySelector('[aria-label="Daily records"] [role="alert"]')?.textContent;
    const picker = () => host.querySelector('[aria-label="Person Lookup Workflow"]');
    expect(host.textContent).toContain("Loading records…");
    expect(host.querySelector('[aria-label="Loading records"]')).toBeTruthy();
    expect.soft(picker()).toBeTruthy();
    await act(async () => response.reject(RECORDS_UNREADABLE));
    const short = runDisplayId(RECORD_RUN, "pl");
    await vi.waitFor(() => expect(alert()).toContain(`run ${short} in Person Lookup`));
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
  const root = await mountRecords({ dailyRecords: selection }, { ...transport, dailyRecords, exportDailyRecords }, host);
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
    const to = host.querySelector<HTMLInputElement>('input[name="to"]');
    await chooseRecordFieldDay(host, "to", "November 18");
    await editInput(search, "date");
    expect(view()?.settingsQuery).toBe("date");
    expect(to?.value).toBe("2026-11-18");
    expect(host.textContent).toContain("Select up to 31 consecutive days in order");
    expect(host.textContent).not.toContain("Showing ");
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
  const wallStart = Date.now();
  const wall = vi.spyOn(Date, "now").mockImplementation(() => wallStart + performance.now());
  const root = await mountRecords({ dailyRecords: dailySelection }, { ...transport, dailyRecords }, host);
  try {
    if (input === "chosen") {
      await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
      await act(async () => {
        monotonic.mockReturnValue(15 * 60_000);
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await chooseRecordDates(host, "Custom date");
      await chooseRecordFieldDay(host, "to", "December 22");
    }
    const alert = () => host.querySelector('[aria-label="Daily records"] [role="alert"]');
    await vi.waitFor(() => expect(alert()?.textContent).toBe("Choose dates through today (Pacific)"));
    expect(alert()?.querySelector("button")).toBeNull();
    expect(dailyRecords).toHaveBeenCalledTimes(input === "linked" ? 1 : 2);
    await chooseRecordDates(host, "Today");
    await vi.waitFor(() => expect(dailyRecords.mock.lastCall?.[0]).toMatchObject({ from: "2026-12-21", to: "2026-12-21" }));
    expect(alert()).toBeNull();
  } finally {
    wall.mockRestore();
    monotonic.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it.each([
  ["Start", 1, "from"], ["End", 4, "to"],
] as const)("keeps a date typed into %s and reads it once", async (_label, day, field) => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => coveredSinceOctober(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords({ dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
    const input = host.querySelector<HTMLInputElement>(`input[name="${field}"]`);
    if (!input) throw new Error("Missing date input");
    await typeRecordDate(host, day, ["2", "0"]);
    expect(input.value).toBe("2026-11-20");
    const changed = { ...selection, [field]: "2026-11-20" };
    await vi.waitFor(() => expect(view()?.dailyRecords).toEqual(changed));
    expect(input.value).toBe("2026-11-20");
    expect(dailyRecords).toHaveBeenCalledTimes(2);
    expect(dailyRecords.mock.lastCall?.[0]).toEqual(changed);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  }
});

it("starts from today's dates when Records is opened again from another Settings tab", async () => {
  const transport = recordsTransport();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query));
  const host = document.body.appendChild(document.createElement("div"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", MeasurementFreeResizeObserver);
  const root = await mountRecords({ dailyRecords: selection }, { ...transport, dailyRecords }, host);
  try {
    await vi.waitFor(() => expect(dailyRecords).toHaveBeenCalledTimes(1));
    await openTab(host, "spreadsheets");
    await openTab(host, "records");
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
