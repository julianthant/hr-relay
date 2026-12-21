import { expect, it } from "vitest";
import { I9_CHECK_ACCOUNTING_EXAMPLE, I9_CHECK_BATCH_ROWS_EXAMPLE, I9CheckAccountingSchema, I9CheckBatchRowsSchema, I9CheckStartResultSchema } from "../../../../src/models/workflows/i9-check/batch.js";
import { ReadRetentionRow } from "../../../../src/models/workflows/i9-check/read-retention-row.js";
import { ReadI9CheckPublication } from "../../../../src/models/workflows/i9-check-start/read-publication.js";
import { ReadI9CheckRequests } from "../../../../src/models/workflows/i9-check-start/read-requests.js";

const batch = I9_CHECK_BATCH_ROWS_EXAMPLE, accounting = I9_CHECK_ACCOUNTING_EXAMPLE;
const person = batch.people[0], row = person.result.row;
const verifiedPerson = accounting.people[0];
const foreignEid = person.eid === "10000002" ? "10000003" : "10000002";

it.each([
  { label: "not-found", result: { ...ReadRetentionRow.example, row: { ...ReadRetentionRow.example.row, recordId: row.recordId } } },
  { label: "ambiguous", result: { identity: { status: "ambiguous", candidateCount: 1, candidateEids: [person.eid], reason: "missing-hire-date" },
    row: { ...ReadRetentionRow.example.row, recordId: row.recordId, foundInUcpath: "Ambiguous in UCPath" } } },
  { label: "different employee", result: { identity: { status: "found", eid: foreignEid, name: row.employeeName },
    row: { ...row, foundInUcpath: "Yes", ucpathEmplId: foreignEid } } },
])("refuses a $label result as a verified person in accounting and publication", ({ result }) => {
  const verified = { ...person, result: ReadRetentionRow.output.parse(result) };
  expect(() => I9CheckAccountingSchema.parse({ ...accounting, people: [{ ...verifiedPerson, result: verified.result }] }))
    .toThrow("A verified person requires an exact UCPath identity match");
  const rows = { ...batch, people: [verified], tracker: { rows: [verified.result.row] } };
  expect(() => I9CheckBatchRowsSchema.parse(rows)).toThrow("A verified person requires an exact UCPath identity match");
  expect(() => I9CheckStartResultSchema.parse({ ...rows, workbook: ReadI9CheckPublication.example.workbook })).toThrow();
});

it.each([
  { employeeName: `${row.employeeName} [synthetic mismatch]` }, { ppsEid: "12345" }, { ucpathEmplId: foreignEid },
  { hireDate: "2020-01-01" }, { separationDate: "2020-01-01" }, { foundInUcpath: "Not found in UCPath" },
  { action: "Shred" }, { reviewerName: "Other Reviewer" }, { notes: "Different evidence" },
])("rejects a tracker row differing in %o from the authenticated person result", change => {
  const rows = { ...batch, tracker: { rows: [{ ...row, ...change }] } };
  expect(() => I9CheckBatchRowsSchema.parse(rows)).toThrow("Every approved person requires one matching result row");
  expect(() => I9CheckStartResultSchema.parse({ ...rows, workbook: ReadI9CheckPublication.example.workbook })).toThrow();
});

it("rejects an exact child identity outside the captured roster membership", () => {
  const result = { identity: { status: "found", eid: foreignEid, name: row.employeeName }, row: { ...row, ucpathEmplId: foreignEid } };
  expect(() => I9CheckBatchRowsSchema.parse({ ...batch, people: [{ ...person, eid: foreignEid, result }], tracker: { rows: [result.row] } }))
    .toThrow("Every published person requires a captured roster match");
});

it.each(["within one person", "across people"])("rejects the same published source page %s", scope => {
  const [source] = person.sources, [entry] = batch.reference.snapshot.rows;
  const second = { eid: foreignEid, sources: [{ ...source, sourcePage: source.sourcePage + 1 }],
    result: { identity: { ...person.result.identity, eid: foreignEid },
      row: { ...row, recordId: "second-record", ucpathEmplId: foreignEid } } };
  const reference = { request: { ...batch.reference.request, keys: [person.eid, foreignEid] },
    snapshot: { ...batch.reference.snapshot, rows: [entry, { ...entry, key: foreignEid, matches: entry.matches.map(match => ({
      ...match, rowId: "second-row", values: match.values.map(value => value.fieldId === "eid" ? { ...value, value: foreignEid } : value),
    })) }] } };
  const rows = { ...batch, personCount: 2, people: [person, second], reference, tracker: { rows: [row, second.result.row] } };
  const result = { ...rows, workbook: ReadI9CheckPublication.example.workbook };
  expect(I9CheckStartResultSchema.parse(result)).toEqual(result);
  const people = scope === "within one person"
    ? [{ ...person, sources: [source, source] }, second]
    : [person, { ...second, sources: [source] }];
  expect(() => I9CheckBatchRowsSchema.parse({ ...rows, people })).toThrow("Each published source page must appear exactly once");
  expect(() => I9CheckStartResultSchema.parse({ ...result, people })).toThrow("Each published source page must appear exactly once");
});

it("rejects publication without a roster match while retaining the verified UCPath evidence as partial", () => {
  const reference = { ...batch.reference, snapshot: { ...batch.reference.snapshot, rows: [{ key: person.eid, state: "missing", matches: [] }] } };
  expect(() => I9CheckBatchRowsSchema.parse({ ...batch, reference })).toThrow("Every published person requires a captured roster match");
  const result = { ...person.result, row: { ...row, ppsEid: "", separationDate: "", action: "", notes: "No roster separation date; review manually." } };
  const partial = { ...accounting, state: "partial", people: [{ ...verifiedPerson, result }],
    heldPages: person.sources.map(source => ({ state: "unresolved-identity", reason: "missing-roster-row", source })) };
  expect(I9CheckAccountingSchema.parse(partial)).toEqual(partial);
});

it("accepts coherent verified accounting and publication examples with matching roster evidence", () => {
  expect(person.result.identity).toMatchObject({ status: "found", eid: person.eid });
  expect(batch.reference.snapshot.rows[0].state).toBe("matched");
  expect(ReadI9CheckRequests.example.children[0]).toMatchObject({ recordId: row.recordId, roster: { rows: [{
    eid: person.eid, ppsEid: row.ppsEid, separationDate: row.separationDate,
  }] } });
  expect(batch.tracker.rows).toEqual([row]);
  expect(I9CheckBatchRowsSchema.parse(batch)).toEqual(batch);
  expect(I9CheckAccountingSchema.parse(accounting)).toEqual(accounting);
  expect(() => I9CheckAccountingSchema.parse({ ...accounting, people: [{ ...verifiedPerson, runId: undefined }] }))
    .toThrow(/"runId"/u);
  expect(I9CheckStartResultSchema.parse(ReadI9CheckPublication.example)).toEqual(ReadI9CheckPublication.example);
  expect(() => I9CheckBatchRowsSchema.parse({ ...batch, tracker: { rows: [{ ...row, recordId: "different-record" }] } })).toThrow();
});

it("accepts a captured roster match in a secondary worksheet when the primary has no match", () => {
  const reference = { ...batch.reference, snapshot: { ...batch.reference.snapshot, rows: [{ key: person.eid, state: "missing", matches: [] }] } };
  const archive = { ...batch.reference, request: { ...batch.reference.request, sheetId: "archive" }, snapshot: { ...batch.reference.snapshot,
    worksheets: [{ sheetId: "archive", name: "Archive" }], rows: batch.reference.snapshot.rows.map(entry => ({ ...entry,
      matches: entry.matches.map(match => ({ ...match, sheetId: "archive" })) })) } };
  const rows = { ...batch, reference, referenceSources: [{ referenceDigest: "a".repeat(64), reference },
    { referenceDigest: "b".repeat(64), reference: archive }] };
  expect(archive.snapshot.rows[0].matches).toHaveLength(1);
  expect(I9CheckBatchRowsSchema.parse(rows)).toEqual(rows);
});
