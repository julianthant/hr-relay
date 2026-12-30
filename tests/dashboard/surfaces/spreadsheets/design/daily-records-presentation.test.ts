import { expect, it } from "vitest";
import { dateShortcuts, emptyRecordsTitle, evidenceNames, exportGroups, recordEvidence, recordTime } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-presentation.js";
import { failureText } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-read.js";
import type { DailyRecord, DailyRecordsQuery } from "../../../../../src/models/dashboard/daily-records.js";
import { PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { dailyRecordsFixture } from "../../../../support/fixtures/dashboard/daily-records-fixture.js";

const QUERY: DailyRecordsQuery = { month: "2026-12", from: "2026-12-21", to: "2026-12-21" };
const page = dailyRecordsFixture(QUERY);

function firstRow(): DailyRecord {
  const [row] = page.rows;
  if (!row) throw new Error("the record fixture has no rows");
  return row;
}

it("names each evidence button by person and attempt without the job, and numbers the repeats", () => {
  const row: DailyRecord = { ...firstRow(), attempt: PositiveIntSchema.parse(1), job: { kind: "position-number", number: "001234" } };
  const names = evidenceNames([row, { ...row, id: "retry", attempt: PositiveIntSchema.parse(2) }, { ...row, id: "repeat" }]);
  expect([...names.values()]).toEqual([
    "Synthetic person", "Synthetic person, attempt 2", "Synthetic person, record 2",
  ]);
});

it.each([
  [{ kind: "position-number" as const, number: "40001234" }, ["Position 40001234"]],
  [{ kind: "employment-record-number" as const, number: "0" }, ["Employment record 0"]],
  [null, []],
])("shows the job %o in the evidence only when there is one", (job, shown) => {
  expect(recordEvidence({ ...firstRow(), job }).filter(({ key }) => key === "Job").map(({ value }) => value)).toEqual(shown);
});

it("shows the start time for one day and the date with it for several", () => {
  const row = firstRow();
  expect(recordTime(row, { from: "2026-12-20", to: "2026-12-20" })).toBe("11:30 PM");
  expect(recordTime(row, { from: "2026-12-19", to: "2026-12-20" })).toMatch(/^Dec 20, .*11:30 PM$/u);
});

it("states the result filter in the dated and the workbook export", () => {
  const query: DailyRecordsQuery = { ...QUERY, outcome: "failed" };
  const labels = exportGroups(query, dailyRecordsFixture(query)).map(group => group.label);
  expect(labels).toHaveLength(2);
  for (const label of labels) expect(label).toMatch(/ · Failed only$/u);
});

it("leaves out every evidence line without a value", () => {
  const row: DailyRecord = { ...firstRow(), outcome: "verified-submission", action: null, document: null, finishedAt: null };
  expect(recordEvidence(row).map(({ key }) => key)).toEqual(["Queued"]);
});

it("shows every evidence time in Pacific time without naming the zone", () => {
  const times = recordEvidence(firstRow()).map(item => item.value).filter(value => /\d\s[AP]M/u.test(value));
  expect(times.length).toBeGreaterThan(0);
  for (const time of times) expect(time).toMatch(/\d\s[AP]M$/u);
});

it("offers a refresh for changed records and no action for a future day", () => {
  expect(failureText({ kind: "stale" }, false)).toEqual({ sentence: "Records changed", action: "Refresh" });
  expect(failureText({ kind: "future" }, false)).toEqual({ sentence: "Choose dates through today (Pacific)" });
  const refusal = { kind: "future", today: "2026-12-21" } as const;
  expect(failureText(refusal, true)).toEqual({ sentence: "Choose dates through today (Pacific)" });
});

it("marks the first shortcut that matches and leaves out one that ends before the first covered day", () => {
  const shortcuts = dateShortcuts({ from: "2026-12-01", to: "2026-12-07" }, "2026-12-07", "2026-12-01");
  expect(shortcuts.filter(shortcut => shortcut.active).map(shortcut => shortcut.label)).toEqual(["Last 7 days"]);
  expect(shortcuts.map(shortcut => shortcut.label)).toEqual(["Today", "Yesterday", "Last 7 days", "Last 30 days", "This month"]);
  expect(shortcuts[3]).toMatchObject({ from: "2026-11-08", to: "2026-12-07" });
  expect(dateShortcuts({ from: "", to: "" }, "2026-12-07", "2026-11-01").at(-1)).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
});

it.each([
  ["No records yet", null, {}],
  ["No records match these filters", "2026-10-01", { outcome: "failed" as const }],
  ["No records today", "2026-10-01", {}],
  ["No records in this period", "2026-10-01", { from: "2026-12-20" }],
])("says %s on an empty page", (title, firstDay, selection) => {
  const today = "2026-12-21";
  const coverage = { firstDay, lastDay: firstDay };
  expect(emptyRecordsTitle({ coverage, selection: { from: today, to: today, ...selection } }, today)).toBe(title);
});

it("says several chosen results match no records on an empty page", () => {
  const today = "2026-12-21";
  const coverage = { firstDay: "2026-10-01", lastDay: "2026-10-01" };
  const selection = { from: today, to: today, outcomes: ["completed" as const, "failed" as const] };
  expect(emptyRecordsTitle({ coverage, selection }, today)).toBe("No records match these filters");
});

it("names a search without a result before the other filters", () => {
  const days = { coverage: { firstDay: "2026-10-01", lastDay: "2026-10-01" }, selection: { from: "2026-12-21", to: "2026-12-21", outcome: "failed" as const } };
  expect(emptyRecordsTitle(days, "2026-12-21", "nobody")).toBe("No records found");
});

it("labels a recorded finish time Done", () => {
  const row = firstRow();
  expect(recordEvidence({ ...row, finishedAt: row.queuedAt }).map(item => item.key)).toContain("Done");
});

it.each([
  [["completed", "failed"], "Done and Failed only"],
  [["completed", "failed", "pending"], "3 results only"],
] as const)("names the checked results %j on every export", (outcomes, only) => {
  const labels = exportGroups({ ...QUERY, outcomes: [...outcomes] }, undefined).map(({ label }) => label);
  expect(labels).toEqual([`Dec 21, 2026 · ${only}`, `Workbook · all dates · ${only}`]);
});
