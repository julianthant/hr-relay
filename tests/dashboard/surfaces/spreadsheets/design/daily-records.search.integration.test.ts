// @vitest-environment jsdom
import readXlsxFile from "read-excel-file/node";
import { act } from "react";
import { expect, it, onTestFinished, vi } from "vitest";
import * as presentation from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-presentation.js";
import { chooseRecordDates, typeRecordDate } from "../../../../support/helpers/dashboard/records-dates.js";
import { RECORDS_ON_FILE, withSearchableRecords } from "../../../../support/helpers/dashboard/records-search-world.js";

const text = (host: HTMLElement) => host.textContent ?? "";
const names = (host: HTMLElement) => [...host.querySelectorAll("tbody th")].map(cell => cell.textContent);
const exportButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find(item => item.textContent?.trim() === "Export");
const TYPED = "maria JOSE";
const FOUND = "O'Example, José María";
const FOUND_DAYS = {
  day: ["2026-08-03"],
  range: ["2026-08-03", "2026-08-01"],
  workbook: ["2026-08-03", "2026-08-01", "2026-07-10"],
};
const all = `${RECORDS_ON_FILE} records · ${RECORDS_ON_FILE} people`;

const pressButton = (host: HTMLElement, label: string) => act(async () => {
  [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label)?.click();
});

async function chooseFiling(host: HTMLElement) {
  await act(async () => host.querySelector<HTMLElement>('[aria-label="All workflows Workflow"]')?.click());
  await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Made-up filing"]')?.click());
}

async function chooseExport(host: HTMLElement, item: number) {
  await vi.waitFor(() => expect(host.querySelector("button.ds-menu-trigger[disabled]")).toBeNull());
  await pressButton(host, "Export");
  await act(async () => document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')[item]?.click());
}

async function exportedRows(file: Blob, format: "xlsx" | "csv") {
  const bytes = Buffer.from(await file.arrayBuffer());
  if (format === "xlsx") return (await readXlsxFile(bytes)).flatMap(({ data }) => data.slice(1).map(row => [row[0], row[1], row[4]]));
  const lines = bytes.toString("utf8").trimEnd().split("\r\n").slice(1);
  return lines.map(line => /^([^,]+),([^,]+),[^,]+,\d+,"([^"]+)",/u.exec(line)?.slice(1));
}

it("lists the records of all workflows newest first, in the order the server sends them", () =>
  withSearchableRecords(async ({ host }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    expect(names(host)).toEqual(Array.from({ length: 100 }, (_, index) => `Example, Person ${RECORDS_ON_FILE - 1 - index}`));
    const workflows = [...host.querySelectorAll("tbody tr")].map(row => row.querySelectorAll("td")[1]?.textContent);
    expect(workflows.slice(0, 4)).toEqual(["Made-up filing", "Made-up transfer", "Made-up filing", "Made-up transfer"]);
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

it("reads once after a pause, keeps the old rows until the answer and never shows an older answer", () =>
  withSearchableRecords(async ({ host, exchanges, type, hold }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const release = hold();
    const reads = exchanges.length;
    const formatted = vi.spyOn(presentation, "recordTime");
    onTestFinished(() => formatted.mockRestore());
    const progress = () => host.querySelectorAll('thead .records-result [role="status"]');
    await type("m");
    expect([...progress()].map(node => node.getAttribute("aria-label"))).toEqual(["Searching records"]);
    expect(formatted).not.toHaveBeenCalled();
    await type("maria");
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 1));
    expect(text(host)).toContain(all);
    expect(text(host)).not.toContain("Previous result");
    expect([...progress()].map(node => node.getAttribute("aria-label"))).toEqual(["Searching records"]);
    const order = host.querySelectorAll('[role="status"].sr-only, thead .records-result [role="status"], tbody tr:first-child th');
    expect([...order].map(node => node.getAttribute("aria-label") ?? node.textContent))
      .toEqual([all, "Searching records", `Example, Person ${RECORDS_ON_FILE - 1}`]);
    expect(progress()[0].textContent).toBe("");
    await type("person 7");
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 2));
    await release();
    await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
    expect(progress()).toHaveLength(0);
    expect(names(host)).not.toContain("O'Example, José María");
  }));

it("locks paging and export on the first edit and ignores a read released before the next search", () =>
  withSearchableRecords(async ({ host, type, hold, exchanges }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const release = hold();
    const reads = exchanges.length;
    await type("maria");
    expect(exportButton(host)?.disabled).toBe(true);
    expect(host.querySelector('nav button:last-child')?.getAttribute("aria-disabled")).toBe("true");
    await pressButton(host, "Next");
    expect(exchanges).toHaveLength(reads);
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 1));
    await type("person 7");
    await release();
    expect(exchanges).toHaveLength(reads + 1);
    expect(text(host)).toContain(all);
    await vi.waitFor(() => expect(text(host)).toContain("19 records · 19 people"));
  }));

it("discards a held download on edit and enables Export only after the typed search is read", () =>
  withSearchableRecords(async ({ host, type, hold, downloads, exchanges }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    const release = hold();
    await chooseExport(host, 1);
    expect(exchanges.at(-1)?.url).toMatch(/daily\/export$/u);
    const requests = exchanges.length;
    await type(TYPED);
    await release();
    expect(exchanges).toHaveLength(requests);
    expect(downloads).toHaveLength(0);
    expect(exportButton(host)?.disabled).toBe(true);
    const answer = hold();
    await vi.waitFor(() => expect(exchanges).toHaveLength(requests + 1));
    expect(exportButton(host)?.disabled).toBe(true);
    await answer();
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
    expect(exportButton(host)?.disabled).toBe(false);
    expect(downloads).toHaveLength(0);
  }));

it("keeps Export off when the custom dates differ from the loaded days", () =>
  withSearchableRecords(async ({ host, exchanges }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    const reads = exchanges.length;
    await chooseRecordDates(host, "Custom date");
    expect(exportButton(host)?.disabled).toBe(false);
    await typeRecordDate(host, 4, ["0", "4"]);
    expect(text(host)).toContain("End is after today");
    expect(exportButton(host)?.disabled).toBe(true);
    await pressButton(host, "Export");
    expect(document.querySelector('[aria-label="Export records"]')).toBeNull();
    expect(exchanges).toHaveLength(reads);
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

const advanceSearch = (ms: number) => act(async () => {
  await vi.advanceTimersByTimeAsync(ms);
});

it("stops the search delay when Records closes just before the read", () =>
  withSearchableRecords(async ({ host, exchanges, type, leave }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const reads = exchanges.length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await type("person");
      await advanceSearch(249);
      expect(vi.getTimerCount()).toBe(1);
      await leave();
      expect(vi.getTimerCount()).toBe(0);
      await advanceSearch(250);
      expect(exchanges).toHaveLength(reads);
    } finally {
      vi.useRealTimers();
    }
  }));

it("resumes only the latest Records search after a fresh visible pause", () =>
  withSearchableRecords(async ({ host, exchanges, type }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    await chooseFiling(host);
    await vi.waitFor(() => expect(names(host)).toHaveLength(52));
    const reads = exchanges.length;
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const show = (state: DocumentVisibilityState) => act(async () => {
      visibility.mockReturnValue(state);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await type("person");
      await advanceSearch(249);
      await show("hidden");
      expect(vi.getTimerCount()).toBe(0);
      await advanceSearch(250);
      await type(TYPED);
      await advanceSearch(500);
      expect(exchanges).toHaveLength(reads);
      await show("visible");
      await advanceSearch(249);
      expect(exchanges).toHaveLength(reads);
      await advanceSearch(1);
      expect(exchanges).toHaveLength(reads + 1);
      expect(JSON.parse(exchanges.at(-1)?.body ?? "{}")).toEqual({
        month: "2026-08", from: "2026-08-03", to: "2026-08-03", workflow: "made-up-filing", search: TYPED,
      });
      await show("hidden");
      await show("visible");
      await advanceSearch(500);
      expect(exchanges).toHaveLength(reads + 1);
    } finally {
      vi.useRealTimers();
      visibility.mockRestore();
    }
    await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
  }));

it("drops a hidden browse replaced by a search and never wakes a closed Records page", () =>
  withSearchableRecords(async ({ host, exchanges, leave, open, type }) => {
    await vi.waitFor(() => expect(text(host)).toContain(all));
    const reads = exchanges.length;
    await leave();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const reveal = () => act(async () => {
      visibility.mockReturnValue("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    try {
      await open();
      expect(exchanges).toHaveLength(reads);
      await type(TYPED);
      await reveal();
      await vi.waitFor(() => expect(names(host)).toEqual([FOUND]));
      expect(exchanges).toHaveLength(reads + 1);
      expect(exchanges.at(-1)?.method).toBe("POST");
      await leave();
      visibility.mockReturnValue("hidden");
      await open();
      await leave();
      await reveal();
      expect(exchanges).toHaveLength(reads + 1);
    } finally {
      visibility.mockRestore();
    }
  }));
