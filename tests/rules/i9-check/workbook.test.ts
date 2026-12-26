import { expect, it } from "vitest";
import { i9CheckTrackerTable } from "../../../src/rules/i9-check/workbook.js";
import { i9MatchOutcome, i9RetentionRow } from "../../../src/rules/i9-check/retention.js";
import { i9Candidate, i9CheckInput } from "../../support/fixtures/i9-check.js";

const row = i9RetentionRow({ input: i9CheckInput, initial: i9MatchOutcome({ hits: [], confirmed: [i9Candidate], dropped: [] }) }).row;
it("keeps one retention row per person using the latest retained observation and preserves padded IDs", () => {
  const table = i9CheckTrackerTable([
    { payload: { rows: [{ ...row, notes: "Latest" }] }, projectedAt: "2026-11-02T00:00:00.000Z" },
    { payload: { rows: [row, { ...row, recordId: "another-person" }] }, projectedAt: "2026-11-01T00:00:00.000Z" },
    { payload: { rows: [row] }, projectedAt: "2026-11-01T00:00:00.000Z" },
  ]);
  expect(table.columns).toEqual(["Employee Name", "PPS EID", "UCPATH Employee ID", "Hire Date (from I-9)", "Separation Date", "Found in UCPath?", "Action", "Reviewer Name", "Notes"]);
  expect(table.rows).toHaveLength(2);
  expect(table.rows[0].values[1]).toBe("000012345");
  expect(table.rows[0].values[8]).toBe("Latest");
  expect(table.rows[1].values[8]).toBe(row.notes);
  expect(JSON.stringify(table)).not.toContain("ssn");
});

it("hides unconfirmed actions when another batch rebuilds the tracker and preserves the journal", () => {
  const missed = { ...row, recordId: "missed", foundInUcpath: "Not found in UCPath", ucpathEmplId: "", action: "Shred" };
  const historical = { rows: [
    missed,
    { ...row, recordId: "ambiguous", foundInUcpath: "Ambiguous in UCPath" },
    { ...row, recordId: "missing-id", ucpathEmplId: "" },
    row,
  ] };
  const table = i9CheckTrackerTable([
    { payload: historical, projectedAt: "2026-11-01T00:00:00.000Z" },
    { payload: { rows: [{ ...row, recordId: "new-person", ucpathEmplId: "10000002", action: "Shred" }] }, projectedAt: "2026-11-03T00:00:00.000Z" },
  ]);
  expect(table.rows.map(({ id, values }) => [id, values[5], values[6]])).toEqual([
    ["missed", "Not found in UCPath", ""],
    ["ambiguous", "Ambiguous in UCPath", ""],
    ["missing-id", "Yes", ""],
    [row.recordId, "Yes", "Keep"],
    ["new-person", "Yes", "Shred"],
  ]);
  expect(historical.rows.map(entry => entry.action)).toEqual(["Shred", "Keep", "Keep", "Keep"]);
});

const latest = { payload: { rows: [{ ...row, notes: "Latest" }] }, projectedAt: "2026-11-02T00:00:00.000Z" };
const older = { payload: { rows: [row] }, projectedAt: "2026-11-01T00:00:00.000Z" };
const conflicting = { payload: { rows: [{ ...row, notes: "Contradiction" }] }, projectedAt: older.projectedAt };

it.each([
  { order: "latest, older, conflicting", records: [latest, older, conflicting] },
  { order: "latest, conflicting, older", records: [latest, conflicting, older] },
  { order: "older, latest, conflicting", records: [older, latest, conflicting] },
  { order: "conflicting, latest, older", records: [conflicting, latest, older] },
  { order: "older, conflicting, latest", records: [older, conflicting, latest] },
  { order: "conflicting, older, latest", records: [conflicting, older, latest] },
])("rejects conflicting older observations in order $order", ({ records }) => {
  expect(() => i9CheckTrackerTable(records)).toThrow("i9-check-tracker-conflicting-observations");
});

it("refuses corrupt payloads and contradictory observations at the same time", () => {
  expect(() => i9CheckTrackerTable([{ payload: { rows: [] }, projectedAt: "2026-11-01T00:00:00.000Z" }])).toThrow();
  expect(() => i9CheckTrackerTable([
    { payload: { rows: [row] }, projectedAt: "2026-11-01T00:00:00.000Z" },
    { payload: { rows: [{ ...row, notes: "Contradiction" }] }, projectedAt: "2026-11-01T00:00:00.000Z" },
  ])).toThrow("i9-check-tracker-conflicting-observations");
});
