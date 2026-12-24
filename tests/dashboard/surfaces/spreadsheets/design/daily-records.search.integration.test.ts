// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { RECORDS_ON_FILE, withSearchableRecords } from "../../../../support/helpers/dashboard/records-search-world.js";

const text = (host: HTMLElement) => host.textContent ?? "";
const names = (host: HTMLElement) => [...host.querySelectorAll("tbody th")].map(cell => cell.textContent);
const all = `${RECORDS_ON_FILE} records · ${RECORDS_ON_FILE} people`;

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
    await type("m");
    await type("maria");
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 1));
    expect(text(host)).toContain(all);
    expect(text(host)).not.toContain("Previous result");
    await type("person 7");
    await vi.waitFor(() => expect(exchanges).toHaveLength(reads + 2));
    await release();
    await vi.waitFor(() => expect(text(host)).toContain("11 records · 11 people"));
    expect(names(host)).not.toContain("O'Example, José María");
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
