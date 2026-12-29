// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { expect, it, vi } from "vitest";
import { ViewRouteSchema } from "../../../../../src/dashboard/app/navigation/view-route-model.js";
import { useDailyRecords, type DailyRecordsViewModel } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-model.js";
import { canExportRecords } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-read.js";
import { WorkflowIdSchema } from "../../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { id } from "../../../../support/helpers/database-foundation/fixtures.js";
import { RECORDS_ON_FILE, withSearchableRecords } from "../../../../support/helpers/dashboard/records-search-world.js";

type World = Parameters<Parameters<typeof withSearchableRecords>[0]>[0];
type Options = NonNullable<Parameters<typeof withSearchableRecords>[1]>;
type Fixture = Parameters<NonNullable<Options["prepare"]>>[0];
type Patch = Parameters<DailyRecordsViewModel["change"]>[0];

const FILING = WorkflowIdSchema.parse("made-up-filing");
const TRANSFER = WorkflowIdSchema.parse("made-up-transfer");
const DAY = { month: "2026-08", from: "2026-08-03", to: "2026-08-03" };
const FILINGS = Math.ceil(RECORDS_ON_FILE / 2);

const cancelRuns = (numbers: readonly number[]) => ({ db, clock }: Fixture) => {
  const service = testRunService(db, clock);
  for (const number of numbers) {
    expect(service.transition({ commandId: id(number + 1000), runId: id(number), expectedVersion: 1,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } }).state).toBe("applied");
  }
};

function withRecordsModel(run: (world: World, model: () => DailyRecordsViewModel) => Promise<void>, prepare?: Options["prepare"]) {
  let shown: DailyRecordsViewModel | undefined;
  const model = () => {
    if (!shown) throw new Error("Records is not open");
    return shown;
  };
  function RecordsProbe() {
    const section = useRef<HTMLElement>(null);
    shown = useDailyRecords(section);
    return createElement("section", { ref: section });
  }
  return withSearchableRecords(world => run(world, model), { page: RecordsProbe, prepare });
}

const total = (model: () => DailyRecordsViewModel) => model().snapshot.value?.totals.records;
const labels = (model: () => DailyRecordsViewModel) => model().snapshot.value?.rows.map(row => row.person?.label);
const change = (model: () => DailyRecordsViewModel, patch: Patch) => act(async () => model().change(patch));

function lastRead({ exchanges }: World) {
  const { url, method, body } = exchanges.at(-1) ?? { url: "http://localhost", method: "", body: undefined };
  const sent: unknown = method === "POST" ? JSON.parse(body ?? "{}") : Object.fromEntries(new URL(url).searchParams);
  return { method, path: new URL(url).pathname, sent };
}

const sends = (world: World, sent: object) => vi.waitFor(() => expect(lastRead(world).sent).toEqual(sent));

it("opens a saved link on its grouped filters and sort and names no person in it", () =>
  withSearchableRecords(async ({ host, exchanges, view }) => {
    const names = () => [...host.querySelectorAll("tbody th")].map(cell => cell.textContent);
    await vi.waitFor(() => expect(names()).toEqual(["Example, Person 1", "Example, Person 2", "O'Example, José María"]));
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({ method: "POST", url: "http://localhost/api/v1/records/daily/search" });
    const saved = { ...DAY, workflowIds: [FILING, TRANSFER], outcomes: ["cancelled", "failed"], sort: "person-asc" };
    expect(JSON.parse(exchanges[0].body ?? "{}")).toEqual(saved);
    expect(view()).toEqual({ dailyRecords: saved });
  }, {
    prepare: cancelRuns([5000, 5001, 5002]),
    view: ViewRouteSchema.parse({ dailyRecords: { ...DAY, workflowIds: [TRANSFER, FILING], outcomes: ["failed", "cancelled"], sort: "person-asc" } }),
  }));

const groups: { filter: string; one: Patch; many: Patch; reversed: Patch; all: Patch; saved: object }[] = [
  { filter: "workflow", one: { workflow: FILING }, many: { workflow: undefined, workflowIds: [TRANSFER, FILING] },
    reversed: { workflowIds: [FILING, TRANSFER] }, all: { workflow: undefined }, saved: { workflowIds: [FILING, TRANSFER] } },
  { filter: "result", one: { outcome: "pending" }, many: { outcome: undefined, outcomes: ["pending", "cancelled"] },
    reversed: { outcomes: ["cancelled", "pending"] }, all: { outcome: undefined }, saved: { outcomes: ["cancelled", "pending"] } },
];

it.each(groups)("moves the $filter filter between one, several and all in single changes", ({ one, many, reversed, all, saved }) =>
  withRecordsModel(async (world, model) => {
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    const settle = async (patch: Patch, selection: object) => {
      await change(model, patch);
      expect(world.view().dailyRecords).toEqual({ ...DAY, ...selection });
      await vi.waitFor(() => expect(model().snapshot.value?.selection).toEqual({ from: DAY.from, to: DAY.to, ...selection }));
      expect(lastRead(world).sent).toEqual({ ...DAY, ...selection });
    };
    await settle(one, one);
    expect(lastRead(world)).toMatchObject({ method: "GET", path: "/api/v1/records/daily" });
    await settle(many, saved);
    expect(lastRead(world)).toMatchObject({ method: "POST", path: "/api/v1/records/daily/search" });
    const reads = world.exchanges.length;
    await change(model, reversed);
    expect(world.exchanges).toHaveLength(reads);
    expect(world.view().dailyRecords).toEqual({ ...DAY, ...saved });
    await settle(one, one);
    expect(world.exchanges).toHaveLength(reads + 1);
    await settle(reversed, saved);
    await settle(all, {});
    expect(lastRead(world).method).toBe("GET");
  }));

it("starts every changed sort or filter on page 1 and keeps the old rows until a sort is answered", () =>
  withRecordsModel(async (world, model) => {
    const turnPage = async () => {
      await act(async () => model().page(100));
      await vi.waitFor(() => expect(model().snapshot.value?.offset).toBe(100));
    };
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    await turnPage();
    const old = model().snapshot.value;
    const release = world.hold();
    await change(model, { sort: "person-asc" });
    expect(model().snapshot).toMatchObject({ loading: true });
    expect(model().snapshot.value).toBe(old);
    expect(old?.offset).toBe(100);
    expect(old?.selection).toEqual({ from: DAY.from, to: DAY.to });
    expect(labels(model)).toEqual(["Example, Person 2", "Example, Person 1", "O'Example, José María"]);
    await sends(world, { ...DAY, sort: "person-asc" });
    expect(lastRead(world).method).toBe("GET");
    await release();
    await vi.waitFor(() => expect(labels(model)?.slice(0, 2)).toEqual(["Example, Person 1", "Example, Person 10"]));
    expect(model().snapshot).toMatchObject({ loading: false, value: { offset: 0, selection: { sort: "person-asc" } } });
    await turnPage();
    expect(labels(model)?.at(-1)).toBe("O'Example, José María");
    await change(model, { workflowIds: [TRANSFER, FILING] });
    const grouped = { ...DAY, workflowIds: [FILING, TRANSFER], sort: "person-asc" };
    await sends(world, grouped);
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    const selectionDigest = model().snapshot.value?.selectionDigest;
    await turnPage();
    expect(lastRead(world).sent).toEqual({ ...grouped, offset: 100, selectionDigest });
    await change(model, { sort: "time-desc" });
    await sends(world, { ...DAY, workflowIds: [FILING, TRANSFER] });
    expect(world.view().dailyRecords).toEqual({ ...DAY, workflowIds: [FILING, TRANSFER] });
    await vi.waitFor(() => expect(model().snapshot.value?.offset).toBe(0));
  }));

it.each<{ effect: "keeps" | "drops"; name: string; patch: Patch }>([
  { effect: "keeps", name: "sort", patch: { sort: "person-asc" } },
  { effect: "drops", name: "workflow group", patch: { workflowIds: [FILING, TRANSFER] } },
  { effect: "drops", name: "result group", patch: { outcomes: ["cancelled", "pending"] } },
])("$effect the retained rows when the $name changes while a search is read", ({ effect, patch }) =>
  withRecordsModel(async (world, model) => {
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    const release = world.hold();
    const reads = world.exchanges.length;
    await act(async () => model().searchField.type("person"));
    await vi.waitFor(() => expect(world.exchanges).toHaveLength(reads + 1));
    expect(total(model)).toBe(RECORDS_ON_FILE);
    const old = model().snapshot.value;
    expect(old?.selection).toEqual({ from: DAY.from, to: DAY.to });
    await change(model, patch);
    expect(model().snapshot).toMatchObject({ loading: true });
    expect(model().snapshot.value).toBe(effect === "keeps" ? old : undefined);
    await release();
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE - 1));
    expect(model().snapshot.value?.selection).toEqual({ from: DAY.from, to: DAY.to, ...patch });
    expect(lastRead(world).sent).toEqual({ ...DAY, ...patch, search: "person" });
    expect(JSON.stringify(world.view())).not.toMatch(/search|"person"/u);
  }));

it("keeps the second page of a grouped selection when another part of the link changes", () =>
  withRecordsModel(async (world, model) => {
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    await change(model, { workflowIds: [FILING, TRANSFER], outcomes: ["cancelled", "pending"], sort: "time-asc" });
    await vi.waitFor(() => expect(labels(model)?.[0]).toBe("O'Example, José María"));
    await act(async () => model().page(100));
    await vi.waitFor(() => expect(model().snapshot.value?.offset).toBe(100));
    const reads = world.exchanges.length;
    await world.visit({ settingsQuery: "display" });
    expect(world.view().settingsQuery).toBe("display");
    expect(model().snapshot.value?.offset).toBe(100);
    expect(world.exchanges).toHaveLength(reads);
  }));

it("exports one workflow with its result group in the chosen order and never several workflows", () =>
  withRecordsModel(async (world, model) => {
    const { downloads, exchanges } = world;
    await vi.waitFor(() => expect(total(model)).toBe(RECORDS_ON_FILE));
    await change(model, { workflow: FILING, sort: "person-desc" });
    await vi.waitFor(() => expect(total(model)).toBe(FILINGS));
    await change(model, { outcomes: ["failed", "cancelled"] });
    await vi.waitFor(() => expect(total(model)).toBe(3));
    const selection = { ...DAY, workflow: FILING, outcomes: ["cancelled", "failed"], sort: "person-desc",
      selectionDigest: model().snapshot.value?.selectionDigest };
    await act(async () => model().download({ scope: "day", format: "csv" }));
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    expect(lastRead(world)).toEqual({ method: "POST", path: "/api/v1/records/daily/export", sent: { selection, scope: "day", format: "csv" } });
    const lines = Buffer.from(await downloads[0].arrayBuffer()).toString("utf8").trimEnd().split("\r\n").slice(1);
    expect(lines.map(line => /"([^"]+)"/u.exec(line)?.[1])).toEqual(["O'Example, José María", "Example, Person 4", "Example, Person 2"]);

    const release = world.hold();
    const before = exchanges.length;
    await act(async () => model().download({ scope: "day", format: "csv" }));
    await vi.waitFor(() => expect(exchanges).toHaveLength(before + 1));
    await change(model, { sort: "person-asc" });
    await release();
    await vi.waitFor(() => expect(model().snapshot.value?.selection.sort).toBe("person-asc"));
    expect(downloads).toHaveLength(1);

    await change(model, { workflowIds: [FILING, TRANSFER] });
    await vi.waitFor(() => expect(total(model)).toBe(4));
    const requests = exchanges.length;
    expect(canExportRecords(model().snapshot, "workbook")).toBe(false);
    await act(async () => model().download({ scope: "workbook", format: "xlsx" }));
    expect(exchanges).toHaveLength(requests);
    expect(downloads).toHaveLength(1);
  }, cancelRuns([5000, 5001, 5002, 5004])));

const press = (host: HTMLElement, label: string) =>
  act(async () => [...host.querySelectorAll("button")].find(button => button.textContent?.trim() === label)?.click());
const activeSort = (host: HTMLElement) => [...host.querySelectorAll('th[aria-sort="ascending"], th[aria-sort="descending"]')]
  .map(cell => `${cell.textContent} ${cell.getAttribute("aria-sort")}`);

it("orders the stored records by Result and returns to the server's newest-first order", () =>
  withSearchableRecords(async world => {
    const { host, view } = world;
    const names = () => [...host.querySelectorAll("tbody th")].slice(0, 3).map(cell => cell.textContent);
    const newest = ["Example, Person 102", "Example, Person 101", "Example, Person 100"];
    await vi.waitFor(() => expect(names()).toEqual(newest));
    expect(activeSort(host)).toEqual([]);
    const steps = [
      { sort: { sort: "result-desc" }, active: ["Result descending"], first: newest },
      { sort: { sort: "result-asc" }, active: ["Result ascending"], first: ["Example, Person 2", "Example, Person 1", "O'Example, José María"] },
      { sort: {}, active: [], first: newest },
    ];
    for (const { sort, active, first } of steps) {
      await press(host, "Result");
      await vi.waitFor(() => expect(activeSort(host)).toEqual(active));
      expect(names()).toEqual(first);
      expect(lastRead(world).sent).toEqual({ ...DAY, ...sort });
      expect(view().dailyRecords).toEqual({ ...DAY, ...sort });
    }
  }, { prepare: cancelRuns([5000, 5001, 5002]) }));

it("keeps the second page on screen while Time returns to page 1 in the same order", () =>
  withSearchableRecords(async world => {
    const { host, hold } = world;
    await vi.waitFor(() => expect(host.textContent).toContain(`1–100 of ${RECORDS_ON_FILE}`));
    await press(host, "Next");
    await vi.waitFor(() => expect(host.textContent).toContain(`101–${RECORDS_ON_FILE} of ${RECORDS_ON_FILE}`));
    const release = hold();
    await press(host, "Time");
    expect(host.textContent).toContain(`101–${RECORDS_ON_FILE} of ${RECORDS_ON_FILE}`);
    expect(host.querySelectorAll("tbody th")).toHaveLength(3);
    expect(activeSort(host)).toEqual([]);
    await release();
    await vi.waitFor(() => expect(host.textContent).toContain(`1–100 of ${RECORDS_ON_FILE}`));
    expect(activeSort(host)).toEqual(["Time descending"]);
    expect(lastRead(world).sent).toEqual(DAY);
  }));

it("returns to the first row after a sort without moving sideways and resets both on a page turn", () =>
  withSearchableRecords(async ({ host, hold }) => {
    await vi.waitFor(() => expect(host.textContent).toContain(`1–100 of ${RECORDS_ON_FILE}`));
    const frame = host.querySelector('[aria-label="Daily record worksheet"]')?.closest(".records-frame");
    if (!frame) throw new Error("the Records table has no frame");
    const position = () => ({ top: frame.scrollTop, left: frame.scrollLeft });
    Object.assign(frame, { scrollTop: 900, scrollLeft: 240 });
    const release = hold();
    await press(host, "Person");
    expect(position()).toEqual({ top: 900, left: 240 });
    expect(activeSort(host)).toEqual([]);
    await release();
    await vi.waitFor(() => expect(activeSort(host)).toEqual(["Person descending"]));
    expect(position()).toEqual({ top: 0, left: 240 });
    await press(host, "Next");
    await vi.waitFor(() => expect(host.textContent).toContain(`101–${RECORDS_ON_FILE} of ${RECORDS_ON_FILE}`));
    expect(position()).toEqual({ top: 0, left: 0 });
  }));
