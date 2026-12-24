import { expect, it } from "vitest";
import { dateShortcuts, emptyRecordsTitle, evidenceNames, exportGroups, recordEvidence, recordGroups } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records-presentation.js";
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

it("puts one person's records together and keeps every record without a verified person on its own", () => {
  const row = firstRow();
  const rows: DailyRecord[] = [
    row, { ...row, id: "second" },
    { ...row, id: "unidentified-1", person: null }, { ...row, id: "unidentified-2", person: null },
    { ...row, id: "restricted-1", identityRestricted: true }, { ...row, id: "restricted-2", identityRestricted: true },
    { ...row, id: "older-1", person: null, unavailableReason: "older-evidence-format" },
    { ...row, id: "older-2", person: null, unavailableReason: "older-evidence-format" },
    { ...row, id: "not-verified-1", person: null, unavailableReason: "identity-not-verified" },
    { ...row, id: "not-verified-2", person: null, unavailableReason: "identity-not-verified" },
  ];
  expect(recordGroups(rows).map(group => group.map(({ id }) => id))).toEqual([
    [row.id, "second"], ["unidentified-1"], ["unidentified-2"], ["restricted-1"], ["restricted-2"],
    ["older-1"], ["older-2"], ["not-verified-1"], ["not-verified-2"],
  ]);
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
