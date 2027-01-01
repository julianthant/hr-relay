import { describe, expect, it } from "vitest";
import { checkedDailyRecordsSelection, readDailyRecordsSelection } from "../../../../src/backend/runs/queries/daily-records.js";
import { DailyRecordsQuerySchema } from "../../../../src/models/dashboard/daily-records.js";
import { FingerprintSchema, IsoInstantSchema, ItemIdSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import type { DailyRecord, DailyRecordsQuery } from "../../../../src/models/dashboard/daily-records.js";

const query = DailyRecordsQuerySchema.parse({ month: "2026-08", from: "2026-08-03", to: "2026-08-03" });
const workflowId = WorkflowIdSchema.parse("separations");
const runId = RunIdSchema.parse("00000000-0000-4000-8000-000000000001");
const row: DailyRecord = {
  id: "row", workflowId, day: query.from, runId, parentRunId: null,
  itemId: ItemIdSchema.parse("00000000-0000-4000-8000-000000000002"), attempt: PositiveIntSchema.parse(1),
  person: { key: FingerprintSchema.parse("a".repeat(64)), label: "Sample person" },
  action: null, job: { kind: "employment-record-number", number: "0" }, document: "Emergency Contact · page 1", outcome: "observed-existing",
  queuedAt: IsoInstantSchema.parse("2026-08-04T06:59:00Z"), finishedAt: null, link: { section: "logs", runId },
};
const source = {
  today: query.from, coverage: { firstDay: query.from, lastDay: query.from },
  workbooks: [workflowId],
  sourceIdentity: "synthetic-profile", generation: 0, personKey: "f".repeat(64), label: () => "Separations",
};

function readSelection(snapshot: typeof source, selection: DailyRecordsQuery, rows: readonly DailyRecord[]) {
  return readDailyRecordsSelection(snapshot, selection, checkedDailyRecordsSelection(snapshot, selection, rows),
    [{ workflowId, day: query.from, records: PositiveIntSchema.parse(rows.length) }]);
}

describe("daily records selection", () => {
  it("counts people separately from attempts, jobs, documents, withheld and unidentified items", () => {
    const rows: DailyRecord[] = [row, { ...row, id: "retry", attempt: PositiveIntSchema.parse(2), outcome: "verified-submission" },
      { ...row, id: "second-job", job: { kind: "employment-record-number", number: "1" }, document: "Emergency Contact · page 2" }, { ...row, id: "unresolved", person: null, outcome: "unknown" },
      { ...row, id: "restricted", person: null, identityRestricted: true, job: null, document: null },
      { ...row, id: "older", person: null, unavailableReason: "older-evidence-format" },
      { ...row, id: "typed", person: null, unavailableReason: "identity-not-verified" },
      { ...row, id: "second-person", person: { key: FingerprintSchema.parse("b".repeat(64)), label: "Sample person" } }];
    const result = readSelection(source, query, rows);
    expect(result.totals).toEqual({ records: 8, distinctPeople: 2, identified: 4, unidentified: 1, restricted: 1, olderFormat: 1, notVerified: 1 });
    expect(result.totals.identified + result.totals.unidentified + result.totals.restricted + result.totals.olderFormat + result.totals.notVerified)
      .toBe(result.totals.records);
    expect(result.workflows).toEqual([{ workflowId, label: "Separations", days: [{ day: query.from, records: 8 }] }]);
    expect(result.rows.map(({ id }) => id).sort()).toEqual(rows.map(({ id }) => id).sort());
  });

  it("refuses a changed or cross-profile selection and preserves filtered totals", () => {
    const filtered = { ...query, outcome: "observed-existing" as const };
    const rows: DailyRecord[] = [row, { ...row, id: "preview", outcome: "preview" }];
    const first = readSelection(source, filtered, rows);
    expect(first.totals.records).toBe(1);
    expect(first.workflows[0]?.days[0]?.records).toBe(2);
    const selected = { ...filtered, selectionDigest: first.selectionDigest };
    expect(readSelection(source, selected, rows)).toEqual(first);
    expect(() => readSelection(source, selected, rows.slice(1))).toThrow();
    expect(() => readSelection({ ...source, sourceIdentity: "other-profile" }, selected, rows)).toThrow();
    expect(() => readSelection({ ...source, personKey: "e".repeat(64) }, selected, rows)).toThrow();
    expect(() => readSelection({ ...source, generation: 1 }, selected, rows)).toThrow();
    expect(() => readSelection(source, { ...selected, month: "2026-09" }, rows)).toThrow();
  });
});

it("keeps all selected rows in the totals while paging deterministic rows", () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({ ...row, id: String(index) }));
  const first = readSelection(source, query, rows);
  expect(first.rows).toHaveLength(100);
  expect(first.nextOffset).toBe(100);
  const next = DailyRecordsQuerySchema.parse({ ...query, offset: first.nextOffset, selectionDigest: first.selectionDigest });
  const second = readSelection(source, next, rows.toReversed());
  expect(second.totals).toEqual(first.totals);
  expect(second.nextOffset).toBeNull();
  expect(new Set([...first.rows, ...second.rows].map(({ id }) => id)).size).toBe(101);
  expect(DailyRecordsQuerySchema.safeParse({ ...query, offset: 100 }).success).toBe(false);
});

it("aggregates an off-page record once across two pages and refreshes totals for a new selection", () => {
  let visits = 0;
  const last = { ...row, id: "zz" };
  Object.defineProperty(last, "identityRestricted", {
    get() {
      visits++;
      return undefined;
    },
  });
  const rows = [...Array.from({ length: 200 }, (_, index) => ({ ...row, id: String(index) })), last];
  const selected = checkedDailyRecordsSelection(source, query, rows);
  const first = readDailyRecordsSelection(source, query, selected, []);
  const next = readDailyRecordsSelection(source, { ...query, offset: 100, selectionDigest: first.selectionDigest }, selected, []);
  expect(visits).toBe(1);
  expect(next.totals).toEqual(first.totals);
  expect(next.totals).toMatchObject({ records: 201, identified: 201, distinctPeople: 1 });
  expect(readSelection({ ...source, generation: 1 }, query, [row]).totals.records).toBe(1);
  expect(readSelection(source, { ...query, outcome: "preview" }, rows).totals.records).toBe(0);
});
