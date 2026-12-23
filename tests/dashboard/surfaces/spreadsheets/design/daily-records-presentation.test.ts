import { expect, it } from "vitest";
import { dateShortcuts, evidenceNames, exportGroups, groupCount, recordEvidence } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-presentation.js";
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

it("says records only when the group cannot continue on another page", () => {
  const row = firstRow();
  const rows = [row, { ...row, id: "second" }];
  expect(groupCount(rows, { rows, totals: { ...page.totals, identified: 2 } })).toBe("2 records");
  expect(groupCount([row], { rows: [row], totals: { ...page.totals, identified: 1 } })).toBe("1 record");
  expect(groupCount([row], { rows, totals: { ...page.totals, identified: 3 } })).toBe("1 on this page");
});

it("counts each kind of missing identity on its own", () => {
  const row: DailyRecord = { ...firstRow(), person: null };
  const totals = { ...page.totals, identified: 90, unidentified: 1 };
  expect(groupCount([row], { rows: [row], totals })).toBe("1 record");
  expect(groupCount([row], { rows: [row], totals: { ...totals, unidentified: 2 } })).toBe("1 on this page");
});

it("names each evidence button by person, job and attempt, and numbers the repeats", () => {
  const row: DailyRecord = { ...firstRow(), attempt: PositiveIntSchema.parse(1) };
  const names = evidenceNames([row, { ...row, id: "retry", attempt: PositiveIntSchema.parse(2) }, { ...row, id: "repeat" }]);
  expect([...names.values()]).toEqual([
    "Synthetic person, Position 001234", "Synthetic person, Position 001234, attempt 2", "Synthetic person, Position 001234, record 2",
  ]);
});

it("states the result filter in the dated and the workbook export", () => {
  const query: DailyRecordsQuery = { ...QUERY, outcome: "failed" };
  const labels = exportGroups(query, dailyRecordsFixture(query)).map(group => group.label);
  expect(labels).toHaveLength(2);
  for (const label of labels) expect(label).toMatch(/ · Failed only$/u);
});

it("marks every evidence time as Pacific", () => {
  const times = recordEvidence(firstRow()).map(item => item.value).filter(value => /\d\s[AP]M/u.test(value));
  expect(times.length).toBeGreaterThan(0);
  for (const time of times) expect(time).toMatch(/[AP]M Pacific$/u);
});

it("offers a refresh for changed records and no action for a future day", () => {
  expect(failureText({ kind: "stale" }, false)).toEqual({ sentence: "Records changed. Refresh the selection.", action: "Refresh selection" });
  expect(failureText({ kind: "future" }, false)).toEqual({ sentence: "Choose dates through today (Pacific)." });
});

it("marks the first shortcut that matches and leaves out one that ends before the first covered day", () => {
  const shortcuts = dateShortcuts({ from: "2026-12-01", to: "2026-12-07" }, "2026-12-07", "2026-12-01");
  expect(shortcuts.filter(shortcut => shortcut.active).map(shortcut => shortcut.label)).toEqual(["Last 7 days"]);
  expect(shortcuts.map(shortcut => shortcut.label)).toEqual(["Today", "Yesterday", "Last 7 days", "Last 30 days", "This month"]);
  expect(shortcuts[3]).toMatchObject({ from: "2026-11-08", to: "2026-12-07" });
  expect(dateShortcuts({ from: "", to: "" }, "2026-12-07", "2026-11-01").at(-1)).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
});
