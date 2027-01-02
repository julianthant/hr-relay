// @vitest-environment jsdom
import readXlsxFile from "read-excel-file/node";
import { act } from "react";
import { expect, it, vi } from "vitest";
import { DailyRecordsExportRequestSchema, DailyRecordsQuerySchema } from "../../../../../src/models/dashboard/daily-records.js";
import { chooseRecordDates, chooseRecordFieldDay, typeRecordDate } from "../../../../support/helpers/dashboard/records-dates.js";
import { RECORDS_ON_FILE, withSearchableRecords } from "../../../../support/helpers/dashboard/records-search-world.js";
import { alertText, withServerDay } from "../../../../support/helpers/dashboard/records-server-day.js";

const text = (host: HTMLElement) => host.textContent ?? "";
const names = (host: HTMLElement) => [...host.querySelectorAll("tbody th")].map(cell => cell.textContent);
const TYPED = "maria JOSE";
const FOUND = "O'Example, José María";
const FOUND_DAYS = {
  day: ["2026-08-03"],
  range: ["2026-08-03", "2026-08-01"],
  workbook: ["2026-08-03", "2026-08-01", "2026-07-10"],
};
const all = `${RECORDS_ON_FILE} records · ${RECORDS_ON_FILE} people`;
function expectLoading(host: HTMLElement) {
  expect(names(host)).toEqual([]);
  expect(text(host)).not.toMatch(/\d+ records? ·|\d+–\d+ of|Previous result/u);
  expect(host.querySelector('[aria-label="Loading records"]')?.getAttribute("aria-busy")).toBe("true");
  const pages = [...host.querySelectorAll('nav[aria-label="Record pages"] button')];
  expect(pages.filter(button => button.getAttribute("aria-disabled") !== "true")).toHaveLength(0);
}

const pressButton = (host: HTMLElement, label: string) => act(async () => {
  [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label)?.click();
});
const chooseFiling = (host: HTMLElement) => checkFilter(host, "Workflow", ["Made-up filing"]);
const chooseFailed = (host: HTMLElement) => checkFilter(host, "Result", ["Failed"]);

async function chooseExport(host: HTMLElement, item: number) {
  await vi.waitFor(() => expect(host.querySelector("button.ds-menu-trigger[disabled]")).toBeNull());
  await pressButton(host, "Export");
  await act(async () => document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')[item]?.click());
}
async function exportedRows(file: Blob, format: "xlsx" | "csv") {
  const bytes = Buffer.from(await file.arrayBuffer());
  if (format === "xlsx") return (await readXlsxFile(bytes)).flatMap(({ data }) => data.slice(1).map(row => [row[0], row[1], row[4]]));
  const lines = bytes.toString("utf8").trimEnd().split("\r\n").slice(1);
  return lines.map(line => {
    const match = /^([^,]+),([^,]+),[^,]+,\d+,"([^"]+)",/u.exec(line);
    if (match === null) throw new Error("Expected a Records CSV row with a quoted name");
    return match.slice(1);
  });
}

it("lists the records of all workflows newest first, in the order the server sends them", () =>
  withSearchableRecords(async ({ host }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    expect(names(host)).toEqual(Array.from({ length: 100 }, (_, index) => `Example, Person ${RECORDS_ON_FILE - 1 - index}`));
    const workflows = [...host.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]?.textContent);
    expect(workflows.slice(0, 4)).toEqual(["Made-up filing", "Made-up transfer", "Made-up filing", "Made-up transfer"]);
  }));

async function checkFilter(host: HTMLElement, kind: string, labels: string[]) {
  await act(async () => host.querySelector<HTMLElement>(`button[aria-label$=" ${kind}"]`)?.click());
  for (const label of labels) {
    const option = document.querySelector<HTMLElement>(`[role="menuitemcheckbox"][aria-label="${label}"]`);
    if (!option) throw new Error(`Missing ${label}`);
    await act(async () => option.click());
    expect(option.getAttribute("aria-checked")).toBe("true");
  }
  await act(async () => host.querySelector<HTMLElement>(`button[aria-label$=" ${kind}"]`)?.click());
}

it("pages a grouped selection in server order and binds a narrowed export to its new digest", () =>
  withSearchableRecords(async ({ host, exchanges, hold, downloads, view }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await checkFilter(host, "Workflow", ["Made-up transfer", "Made-up filing"]);
    await checkFilter(host, "Result", ["Pending", "Failed"]);
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const filters = { workflowIds: ["made-up-filing", "made-up-transfer"], outcomes: ["failed", "pending"] };
    expect(view().dailyRecords).toMatchObject(filters);
    expect(text(host)).toContain("2 workflows");
    expect(text(host)).toContain("2 results");
    await pressButton(host, "Next");
    await vi.waitFor(() => expect(text(host)).toContain("101–103 of 103"));
    const release = hold();
    const timeHeading = host.querySelector("th.records-time");
    const time = timeHeading?.querySelector("button");
    if (!timeHeading || !time) throw new Error("Missing Time sort control");
    await act(async () => time.focus());
    await pressButton(host, "Time");
    expectLoading(host);
    expect(time.getAttribute("aria-disabled")).toBe("true");
    expect(timeHeading.getAttribute("aria-sort")).toBe("none");
    expect(host.querySelector<HTMLButtonElement>("button.ds-menu-trigger:disabled")?.textContent).toBe("Export");
    await pressButton(host, "Time");
    expect(view().dailyRecords?.sort).toBeUndefined();
    await release();
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 103"));
    expect(document.activeElement === time).toBe(true);
    expect(timeHeading.getAttribute("aria-sort")).toBe("descending");
    await pressButton(host, "Time");
    await vi.waitFor(() => expect(names(host)[0]).toBe(FOUND));
    expect(timeHeading.getAttribute("aria-sort")).toBe("ascending");
    await pressButton(host, "Next");
    await vi.waitFor(() => expect(names(host)).toEqual(["Example, Person 100", "Example, Person 101", "Example, Person 102"]));
    const page: unknown = JSON.parse(exchanges.at(-1)?.body ?? "{}");
    expect(page).toMatchObject({ ...filters, sort: "time-asc", offset: 100 });
    const { selectionDigest } = DailyRecordsQuerySchema.parse(page);
    expect(typeof selectionDigest).toBe("string");
    await pressButton(host, "Export");
    const options = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(options.map(item => item.textContent)).toEqual(["Made-up filing", "Made-up transfer"]);
    await act(async () => options[0]?.click());
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    expect(downloads).toHaveLength(0);
    expect(view().dailyRecords?.workflowIds).toBeUndefined();
    expect(host.querySelector("thead .records-workflow")).toBeNull();
    await chooseExport(host, 0);
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    const request: unknown = JSON.parse(exchanges.at(-1)?.body ?? "{}");
    expect(request).toMatchObject({ selection: { workflow: "made-up-filing", outcomes: filters.outcomes, sort: "time-asc" } });
    expect(DailyRecordsExportRequestSchema.parse(request).selection.selectionDigest).not.toBe(selectionDigest);
    expect((await exportedRows(downloads[0], "xlsx")).map(row => row[2])).toEqual(names(host));
    await checkFilter(host, "Result", ["All results"]);
    await checkFilter(host, "Workflow", ["All workflows"]);
    await vi.waitFor(() => expect(text(host)).toContain(all));
    expect(view().dailyRecords?.outcomes).toBeUndefined();
    expect(view().dailyRecords?.workflow).toBeUndefined();
    await pressButton(host, "Time");
    await vi.waitFor(() => expect(names(host)[0]).toBe("Example, Person 102"));
    expect(timeHeading.getAttribute("aria-sort")).toBe("none");
  }));

it.each(["Person", "Workflow", "Result"])("cycles %s through both directions and normal order", column =>
  withSearchableRecords(async ({ host, view, exchanges }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const heading = [...host.querySelectorAll("thead th")].find(cell => cell.textContent === column);
    for (const direction of ["descending", "ascending", "none"]) {
      await pressButton(host, column);
      await vi.waitFor(() => expect(heading?.getAttribute("aria-sort")).toBe(direction));
      const sort = direction === "none" ? undefined : `${column.toLowerCase()}-${direction === "ascending" ? "asc" : "desc"}`;
      expect(view().dailyRecords?.sort).toBe(sort);
      const request = exchanges.at(-1);
      if (!request) throw new Error("Missing Records request");
      expect(request.method).toBe("GET");
      const parameters = new URL(request.url).searchParams;
      expect(parameters.getAll("sort")).toEqual(sort ? [sort] : []);
      expect(heading?.querySelector("button.ds-table-sort > svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(heading?.querySelector("svg")?.classList.contains("lucide-arrow-up")).toBe(direction === "ascending");
    }
    expect(names(host)[0]).toBe("Example, Person 102");
    if (column === "Workflow") {
      await pressButton(host, column);
      await vi.waitFor(() => expect(heading?.getAttribute("aria-sort")).toBe("descending"));
      await chooseFiling(host);
      await vi.waitFor(() => expect(names(host)).toHaveLength(52));
      expect(view().dailyRecords?.sort).toBeUndefined();
      expect(host.querySelector("thead .records-workflow")).toBeNull();
    }
  }));

it("finds a person beyond the loaded page by name or employee ID and keeps the typed text out of every address", () =>
  withSearchableRecords(async ({ host, exchanges, type, view }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    expect(names(host)).toHaveLength(100);
    expect(names(host)).not.toContain("O'Example, José María");
    for (const typed of ["maria JOSE", "oexample", "10000001"]) {
      await type(typed);
      await vi.waitFor(() => expect(JSON.parse(exchanges.at(-1)?.body ?? "{}")).toMatchObject({ search: typed }));
      await vi.waitFor(() => expect(names(host)).toEqual(["O'Example, José María"]));
      expect(text(host)).toContain("1 record · 1 person");
    }
    for (const { url } of exchanges) expect(url).not.toMatch(/maria|oexample|10000001|search=/iu);
    expect(JSON.stringify(view())).not.toMatch(/maria|oexample|10000001|search/iu);
    expect(text(host)).not.toContain("10000001");
  }));

it("pages through the found records only", () =>
  withSearchableRecords(async ({ host, exchanges, type }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await type("person");
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 102"));
    const next = [...host.querySelectorAll("button")].find(button => button.textContent === "Next");
    next?.click();
    await vi.waitFor(() => expect(text(host)).toContain("101–102 of 102"));
    expect(JSON.parse(exchanges.at(-1)?.body ?? "{}")).toMatchObject({ search: "person", offset: 100 });
  }));

it("hides the earlier rows from the first typed letter, reads once after a pause and never shows an older answer", () =>
  withSearchableRecords(async ({ host, exchanges, type, press, hold }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const field = host.querySelector('input[aria-label="Search records"]');
    await press("m");
    const release = hold();
    const reads = exchanges.length;
    await type("m");
    expectLoading(host);
    expect(host.querySelector('[role="status"][aria-label="Searching records"]')).toBeTruthy();
    await type("maria");
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 1));
    expectLoading(host);
    await type("person 7");
    expectLoading(host);
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 2));
    await release();
    await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
    expect(exchanges).toHaveLength(reads + 2);
    expect(names(host)).not.toContain("O'Example, José María");
    expect(document.activeElement === field).toBe(true);
  }));

function controlVisibility() {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  return {
    show: (next: DocumentVisibilityState) => act(async () => {
      visibility.mockReturnValue(next);
      document.dispatchEvent(new Event("visibilitychange"));
    }),
    [Symbol.dispose]: () => visibility.mockRestore(),
  };
}

const advanceSearchPause = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function expectSearchRequest(exchange: { body: string | undefined } | undefined, search: string) {
  expect(JSON.parse(exchange?.body ?? "{}")).toMatchObject({ search });
}

it("resumes only the latest Records search across hide, re-hide and close", async () => {
  using visibility = controlVisibility();
  const { show } = visibility;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    await withSearchableRecords(async ({ host, exchanges, type, hold, leave, open }) => {
      await vi.waitFor(() => expect(text(host)).toContain(all));
      const readCount = exchanges.length;
      await type("m");
      await advanceSearchPause(249);
      expect(exchanges).toHaveLength(readCount);
      await show("hidden");
      await advanceSearchPause(1_000);
      await type("maria");
      await advanceSearchPause(249);
      expect(exchanges).toHaveLength(readCount);
      expectLoading(host);

      const releaseOld = hold();
      await show("visible");
      expect(exchanges).toHaveLength(readCount);
      await advanceSearchPause(1);
      expect(exchanges).toHaveLength(readCount + 1);
      expectSearchRequest(exchanges.at(-1), "maria");
      const old = exchanges.at(-1);
      await show("hidden");
      expect(old?.signal?.aborted).toBe(true);
      await advanceSearchPause(1_000);
      expect(exchanges).toHaveLength(readCount + 1);

      const releaseInterrupted = hold();
      await show("visible");
      expect(exchanges).toHaveLength(readCount + 2);
      expectSearchRequest(exchanges.at(-1), "maria");
      const interrupted = exchanges.at(-1);
      await show("hidden");
      expect(interrupted?.signal?.aborted).toBe(true);
      await releaseInterrupted();
      expectLoading(host);
      await type("person 7");
      await advanceSearchPause(250);
      expect(exchanges).toHaveLength(readCount + 2);
      await show("visible");
      await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
      expect(exchanges).toHaveLength(readCount + 3);
      expectSearchRequest(exchanges.at(-1), "person 7");
      await releaseOld();
      expect(text(host)).toContain("19 records · 19 people");
      expect(names(host)).not.toContain(FOUND);

      await type("maria");
      await leave();
      await advanceSearchPause(1_000);
      expect(exchanges).toHaveLength(readCount + 3);
      await show("hidden");
      await open();
      await advanceSearchPause(1_000);
      expect(exchanges).toHaveLength(readCount + 3);
      await show("visible");
      await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
      expect(exchanges).toHaveLength(readCount + 4);
      expectSearchRequest(exchanges.at(-1), "maria");
      await show("hidden");
      await show("visible");
      await advanceSearchPause(1_000);
      expect(exchanges).toHaveLength(readCount + 4);

      const releaseClosed = hold();
      await type("person 7");
      await advanceSearchPause(250);
      const closed = exchanges.at(-1);
      expect(exchanges).toHaveLength(readCount + 5);
      await leave();
      expect(closed?.signal?.aborted).toBe(true);
      await releaseClosed();
      await advanceSearchPause(1_000);
      expect(exchanges).toHaveLength(readCount + 5);
      await open();
      await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
      expect(exchanges).toHaveLength(readCount + 6);
      expectSearchRequest(exchanges.at(-1), "person 7");
    });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps an explicit Records export in flight while the document is hidden", () =>
  withSearchableRecords(async ({ host, exchanges, hold, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    using visibility = controlVisibility();
    const { show } = visibility;
    const release = hold();
    await chooseExport(host, 0);
    expect(text(host)).toContain("Preparing download");
    const request = exchanges.at(-1);
    const sent = exchanges.length;
    await show("hidden");
    expect(request?.signal?.aborted).toBe(false);
    await release();
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    await show("visible");
    expect(exchanges).toHaveLength(sent);
  }));

it("shows the rows again when the typed letter is taken out before the pause ends", () =>
  withSearchableRecords(async ({ host, type }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await type("m");
    expectLoading(host);
    await type("");
    await vi.waitFor(() => expect(text(host)).toContain(all));
    expect(names(host)).toHaveLength(100);
  }));

it("shows loading in place of the earlier rows for every page, refresh, filter and date change", () =>
  withSearchableRecords(async ({ host, hold }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const changes: readonly [() => Promise<void>, string][] = [
      [() => pressButton(host, "Next"), `101–${RECORDS_ON_FILE} of ${RECORDS_ON_FILE}`],
      [() => chooseRecordDates(host, "Today"), `1–100 of ${RECORDS_ON_FILE}`],
      [() => chooseRecordDates(host, "Today"), `1–100 of ${RECORDS_ON_FILE}`],
      [() => chooseFiling(host), "52 records"],
      [() => chooseRecordDates(host, "Last 7 days"), "54 records"],
      [() => chooseFailed(host), "No records match these filters"],
    ];
    for (const [change, answer] of changes) {
      const release = hold();
      await change();
      expectLoading(host);
      await release();
      await vi.waitFor(() => expect(text(host)).toContain(answer));
    }
  }));

it("drops a pending download and turns the export choices off from the first typed letter", () =>
  withSearchableRecords(async ({ host, exchanges, type, hold, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    const release = hold();
    await chooseExport(host, 0);
    const exported = () => exchanges.filter(({ url }) => url.endsWith("/daily/export"));
    expect(exported()).toHaveLength(1);
    await type(TYPED);
    await pressButton(host, "Export");
    const choices = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
    expect(choices.map(choice => choice.getAttribute("aria-disabled"))).toEqual(["true", "true", "true", "true"]);
    await act(async () => choices[2]?.click());
    await release();
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
    expect(exported()).toHaveLength(1);
    expect(downloads).toHaveLength(0);
  }));

it.each([
  { edit: "a Start day typed but not finished", field: "from" as const, change: (host: HTMLElement) => typeRecordDate(host, 1, ["1"], false) },
  { edit: "a cleared Start day", field: "from" as const, change: (host: HTMLElement) => typeRecordDate(host, 1, ["Backspace"], false) },
  { edit: "an End after today", field: "to" as const, change: (host: HTMLElement) => typeRecordDate(host, 4, ["1", "0"]) },
  { edit: "a calendar day before Start", field: "to" as const, change: (host: HTMLElement) => chooseRecordFieldDay(host, "to", "August 1") },
])("drops a pending download at $edit and exports again once the dates return", ({ field, change }) =>
  withSearchableRecords(async ({ host, exchanges, hold, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    await chooseRecordDates(host, "Custom date");
    const release = hold();
    await chooseExport(host, 0);
    expect(text(host)).toContain("Preparing download");
    const sent = exchanges.length;
    await change(host);
    expect(names(host)).toEqual([]);
    expect(text(host)).not.toContain("Preparing download");
    expect(host.querySelector<HTMLButtonElement>("button.ds-menu-trigger:disabled")?.textContent).toBe("Export");
    await release();
    await chooseRecordFieldDay(host, field, "August 3");
    expect(names(host)).toHaveLength(52);
    expect(exchanges).toHaveLength(sent);
    await chooseExport(host, 1);
    await vi.waitFor(() => expect(downloads).not.toHaveLength(0));
    expect(await exportedRows(downloads[0], "csv")).toHaveLength(52);
    expect(downloads).toHaveLength(1);
  }));

it("reports no refusal of a download that an edited date dropped", () =>
  withSearchableRecords(async ({ host, arrive, hold, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    await chooseRecordDates(host, "Custom date");
    arrive();
    const release = hold();
    await chooseExport(host, 0);
    await typeRecordDate(host, 4, ["1", "0"]);
    expect(text(host)).toContain("End is after today");
    expect(text(host)).not.toContain("Preparing download");
    await release();
    await chooseRecordFieldDay(host, "to", "August 3");
    expect(names(host)).toHaveLength(52);
    expect(text(host)).not.toContain("Records changed");
    expect(downloads).toHaveLength(0);
  }));

it("says No records found, clears with Escape and brings the search back from memory only", () =>
  withSearchableRecords(async ({ host, type, press, leave, open, view }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await type("nobody");
    await vi.waitFor(() => expect(text(host)).toContain("No records found"));
    await press("Escape");
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await type("maria");
    await leave();
    expect(JSON.stringify(view())).not.toContain("maria");
    await open();
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Search records"]')?.value).toBe("maria");
    await vi.waitFor(() => expect(names(host)).toEqual(["O'Example, José María"]));
  }));

it.each(Object.entries(FOUND_DAYS))("exports only the found records of the %s as Excel and CSV", (scope, days) =>
  withSearchableRecords(async ({ host, exchanges, type, view, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    if (scope === "range") await chooseRecordDates(host, "Last 7 days");
    await chooseFiling(host);
    await type(TYPED);
    await vi.waitFor(() => expect(names(host)).toEqual((scope === "range" ? FOUND_DAYS.range : FOUND_DAYS.day).map(() => FOUND)));
    for (const [index, format] of (["xlsx", "csv"] as const).entries()) {
      await chooseExport(host, index + (scope === "workbook" ? 2 : 0));
      await vi.waitFor(() => expect(downloads).toHaveLength(index + 1));
      expect(await exportedRows(downloads[index], format)).toEqual(days.map(day => [day, "Made-up filing", FOUND]));
      const { url, method, body } = exchanges.at(-1) ?? {};
      expect([method, url]).toEqual(["POST", "http://localhost/api/v1/records/daily/export"]);
      expect(JSON.parse(body ?? "{}")).toMatchObject({ scope, format, selection: { search: TYPED, workflow: "made-up-filing" } });
    }
    for (const { url } of exchanges) expect(url).not.toMatch(/maria|search=/iu);
    expect(JSON.stringify(view())).not.toMatch(/maria|search/iu);
  }));

it("names the typed text in no message, notification or console line when an export is refused", () =>
  withSearchableRecords(async ({ host, type, arrive, downloads }) => {
    const lines = (["log", "info", "warn", "error", "debug"] as const).map(level => vi.spyOn(console, level));
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await type(TYPED);
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
    arrive();
    await chooseExport(host, 0);
    await vi.waitFor(() => expect(text(host)).toContain("Records changed"));
    expect(downloads).toHaveLength(0);
    expect(document.body.textContent).not.toContain(TYPED);
    for (const line of lines) {
      expect(line.mock.calls.flat().map(String).join("\n")).not.toContain(TYPED);
      line.mockRestore();
    }
    await pressButton(host, "Refresh");
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
    await chooseExport(host, 0);
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
  }));

it("starts every new search at page 1, also when the same words return", () =>
  withSearchableRecords(async ({ host, exchanges, type }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await type("person");
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 102"));
    await pressButton(host, "Next");
    await vi.waitFor(() => expect(text(host)).toContain("101–102 of 102"));
    await type("person 7");
    await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
    await type("person");
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 102"));
    const last: unknown = JSON.parse(exchanges.at(-1)?.body ?? "{}");
    expect(last).toMatchObject({ search: "person" });
    expect(last).not.toHaveProperty("offset");
    expect(last).not.toHaveProperty("selectionDigest");
  }));

it("shows page 1 when a search is cleared after page 2 and a record arrived meanwhile", () =>
  withSearchableRecords(async ({ host, type, arrive }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await pressButton(host, "Next");
    await vi.waitFor(() => expect(text(host)).toContain(`101–${RECORDS_ON_FILE} of ${RECORDS_ON_FILE}`));
    await type("maria");
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
    arrive();
    await type("");
    await vi.waitFor(() => expect(text(host)).toContain(`1–100 of ${RECORDS_ON_FILE + 1}`));
    expect(names(host)[0]).toBe("Example, Person 950");
    expect(text(host)).not.toContain("Records changed");
  }));

const FOCUS_OUTCOMES = [
  { outcome: "moves focus from the lost pager button to Records", moved: false },
  { outcome: "leaves focus where the operator moved it", moved: true },
];

type FailedRecordsRead = {
  host: HTMLElement; moved: boolean; hold: () => () => Promise<void>; answered?: () => Promise<void>;
  sentence: RegExp; action: string; recovered: string; recover?: () => void; control?: string;
};

async function expectFocusAfterFailedRead({ host, moved, hold, answered, sentence, action, recovered, recover, control = "Next" }: FailedRecordsRead) {
  const section = host.querySelector<HTMLElement>('section[aria-label="Daily records"]');
  const search = host.querySelector<HTMLElement>('input[aria-label="Search records"]');
  if (!section || !search) throw new Error("the Records page has no section or search field");
  const trigger = [...section.querySelectorAll("button")].find(button => button.textContent?.trim() === control);
  if (!trigger) throw new Error(`Missing Records control ${control}`);
  const focus = vi.spyOn(section, "focus");
  const release = hold();
  await act(async () => trigger.focus());
  await act(async () => trigger.click());
  expectLoading(host);
  expect(document.activeElement === trigger).toBe(true);
  if (moved) await act(async () => search.focus());
  expect(document.activeElement === (moved ? search : trigger)).toBe(true);
  expect(focus.mock.calls).toEqual([]);
  await release();
  await answered?.();
  await vi.waitFor(() => expect(alertText(host)).toMatch(sentence));
  expect(trigger.isConnected).toBe(false);
  expect(names(host)).toEqual([]);
  expect(document.activeElement === (moved ? search : section)).toBe(true);
  expect(focus.mock.calls).toEqual(moved ? [] : [[{ preventScroll: true }]]);
  recover?.();
  await pressButton(host, action);
  await vi.waitFor(() => expect(text(host)).toContain(recovered));
  expect(alertText(host)).toBeUndefined();
  expect(document.activeElement === section).toBe(true);
}

it.each(FOCUS_OUTCOMES)("$outcome when a record arrives before a page change, and Refresh shows it on page 1", ({ moved }) =>
  withSearchableRecords(async ({ host, exchanges, arrive, hold, downloads }) => {
    await vi.waitFor(() => expect(text(host)).toContain(`1–100 of ${RECORDS_ON_FILE}`));
    const reads = exchanges.length;
    arrive();
    await expectFocusAfterFailedRead({
      host, moved, hold, sentence: /^Records changed/u, action: "Refresh", recovered: `1–100 of ${RECORDS_ON_FILE + 1}`,
      answered: async () => {
        await vi.waitFor(() => expect(exchanges.length).toBeGreaterThanOrEqual(reads + 2));
        await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 3));
      },
    });
    expect(names(host)).toHaveLength(100);
    expect(names(host)[0]).toBe("Example, Person 950");
    const asked = exchanges.slice(reads).map(({ url }) => new URL(url).searchParams);
    expect(asked.map(query => [query.get("offset"), query.has("selectionDigest")])).toEqual([
      ["100", true], ["100", true], ["100", true], [null, false],
    ]);
    expect(exchanges.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(downloads).toHaveLength(0);
  }));

it.each(FOCUS_OUTCOMES)("$outcome when a page change cannot load, and Retry shows page 1", ({ moved }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, server, hold }) => {
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 101"));
    server("2026-12-21", true);
    await expectFocusAfterFailedRead({
      host, moved, hold, sentence: /^Could not load records/u, action: "Retry", recovered: "1–100 of 101",
      recover: () => server("2026-12-21"),
    });
  }));

it.each([
  { outcome: "moves focus from the lost heading to Records", moved: false },
  { outcome: "keeps focus in Search records", moved: true },
])("$outcome when a Person sort cannot load", ({ moved }) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, server, hold }) => {
    await vi.waitFor(() => expect(text(host)).toContain("1–100 of 101"));
    server("2026-12-21", true);
    await expectFocusAfterFailedRead({
      host, moved, hold, control: "Person", sentence: /^Could not load records/u, action: "Retry", recovered: "1–100 of 101",
      recover: () => server("2026-12-21"),
    });
    expect(host.querySelector('thead th[aria-sort="descending"]')?.textContent).toBe("Person");
  }));
