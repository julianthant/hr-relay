import assert from "node:assert/strict";
import { expect, it } from "vitest";
import { i9CheckApprovedPeople } from "../../../src/rules/i9-check/pages.js";
import { i9CheckPersonRequests, i9CheckBatchRows, i9CheckPersonAccounting } from "../../../src/rules/i9-check/batch.js";
import { I9CheckAccountingSchema } from "../../../src/models/workflows/i9-check/batch.js";
import { I9CheckStartInput, i9CheckStartMatchKey, I9_CHECK_REFERENCE } from "../../../src/models/workflows/i9-check/start.js";
import { ReadI9CheckRows } from "../../../src/models/workflows/i9-check-start/read-rows.js";
import { WorkbookReferenceReadSchema } from "../../../src/models/processing/workbooks/read-reference.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { deriveItemId } from "../../../src/rules/identity/logical-item.js";
import { i9CheckMatchKey } from "../../../src/models/workflows/i9-check/input.js";
import { i9EmploymentCandidates, i9RetentionRow } from "../../../src/rules/i9-check/retention.js";
import { i9ApprovedSource } from "../../support/fixtures/i9-check-start.js";
import { i9Search } from "../../support/fixtures/i9-check.js";
import { operatorOcrFields, operatorOcrRecordId, OcrApprovedSnapshotSchema } from "../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../src/models/ocr/review-record.js";
import { SubmittedRecordSchema } from "../../../src/models/ocr/extraction.js";

function retainedRead<T>(reference: T) {
  const referenceDigest = FingerprintSchema.parse("a".repeat(64));
  return { state: "read" as const, referenceDigest, reference, sources: [{ referenceDigest, reference }] };
}
function fixture() {
  const first = i9ApprovedSource(1, [{ eid: "10000001", kind: "i9-section1", dob: "01/15/2000" }, { eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" }]);
  const second = i9ApprovedSource(2, [
    { eid: "10000002", firstName: "Blair", kind: "i9-section1" },
    { eid: "10000002", firstName: "Blair", kind: "i9-section2", hireDate: "06/01/2020" },
  ]);
  const request = I9CheckStartInput.parse({ documents: [first.requestDocument, second.requestDocument], asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  const selection = { state: "ready" as const, sources: [first.source, second.source] };
  return { request, selection, people: i9CheckApprovedPeople({ request, selection }) };
}

it.each([false, true])("retains both approved section coordinates for an operator-added I-9 person (unidentified Section 1: %s)", unnamed => {
  const f = i9ApprovedSource(1, [{ eid: "10000001", kind: "i9-section1", dob: "01/15/2000", unnamed },
    { eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" }]);
  const [first, second] = f.review.records;
  if (first === undefined || second === undefined) throw new Error("Missing paired fixture");
  const seed = { review: f.review, identities: [] }, commandId = "00000000-0000-4000-8000-000000000906";
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "i9-section1", sourcePage: 1 }, { pageKind: "i9-section2", sourcePage: 2 }]);
  const values = SubmittedRecordSchema.parse({ answers: Object.fromEntries(first.fields.answers.map(answer => {
    if (answer.path === "firstName") return [answer.path, { state: "read", raw: "Avery", confidence: 1 }];
    const held = answer.state === "absent" && answer.reason === "not-on-form" ? second.fields.answers.find(other => other.path === answer.path) : answer;
    if (held === undefined) throw new Error("Missing paired field");
    return [held.path, held.state === "absent" ? { state: "absent", reason: held.reason } : { state: "read", raw: held.raw, confidence: held.confidence }];
  })) }).answers;
  const manual = { recordId: operatorOcrRecordId(seed, commandId), assertedEid: f.source.snapshot.records[0].assertedEid, discarded: false,
    fields: operatorOcrFields(seed, pages, values, f.source.snapshot.approvedAt),
    provenance: { kind: "operator-added", commandId, createdAt: f.source.snapshot.approvedAt, pages } };
  const snapshot = OcrApprovedSnapshotSchema.parse({ ...f.source.snapshot, selectedRecordIds: [manual.recordId], records: [manual] });
  const request = I9CheckStartInput.parse({ documents: [f.requestDocument], asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  const people = i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [{ ...f.source, snapshot }] } });
  expect(f.source.review.records.some(record => record.recordId === manual.recordId)).toBe(false);
  expect(people.people).toHaveLength(1);
  expect(people.people[0].person).toMatchObject({ dob: "2000-01-15", hireDate: "2020-06-01", sourcePages: [1, 2] });
  expect(people.people[0].sources.map(source => [source.recordId, source.sourcePage])).toEqual([[manual.recordId, 1], [manual.recordId, 2]]);
  expect(people.people[0].sources.map(source => [source.originalRecordId, source.approvedSection]))
    .toEqual([[first.recordId, "i9-section1"], [second.recordId, "i9-section2"]]);
  expect(f.review.grouping.unidentified).toEqual(unnamed ? [1] : []);
  expect(people.people[0].sources.map(source => source.pageKind)).toEqual(["i9-section1", "i9-section2"]);
  const swapped = OcrOperatorPagesSchema.parse(pages.map(page => ({ ...page, sourcePage: 3 - page.sourcePage })));
  expect(() => i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [{ ...f.source,
    snapshot: { ...snapshot, records: [{ ...manual, provenance: { ...manual.provenance, pages: swapped } }] } }] } }))
    .toThrow("i9-check-source-section-mismatch");
  expect(() => i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [{ ...f.source,
    snapshot: { ...snapshot, records: [{ ...manual, provenance: undefined }] } }] } })).toThrow("ocr-review-record-source-missing");
});
function reference(f: ReturnType<typeof fixture>) {
  return WorkbookReferenceReadSchema.shape.reference.parse({ request: { typeId: "action-history", libraryId: "action-history", sheetId: "history", expectedVersion: 8,
    keys: f.people.people.map(person => person.eid), fields: [...I9_CHECK_REFERENCE.fields] }, snapshot: { libraryId: "action-history", version: 8,
    type: { id: "action-history", name: "Action History", keyFieldId: "eid", fields: [...I9_CHECK_REFERENCE.fields], defaultWorkbookId: "action-history" }, worksheets: [{ sheetId: "history", name: "Action History" }],
    rows: f.people.people.map(person => ({ key: person.eid, state: "matched", matches: [{ sheetId: "history", rowId: `history-${person.eid}`,
      values: [{ fieldId: "eid", value: person.eid }, { fieldId: "ppsEid", value: "000012345" },
        { fieldId: "separationDate", value: { type: "date", value: "2024-01-01T00:00:00.000Z" } }, { fieldId: "roster.action", value: "TER" }] }] })),
  } });
}
it("groups sections from multiple PDFs into one person each while retaining source coordinates and the captured revision", () => {
  const f = fixture();
  expect(f.people.people).toHaveLength(2);
  expect(new Set(f.people.people.map(person => person.recordId)).size).toBe(2);
  for (const person of f.people.people) expect(person.recordId).not.toContain(person.eid);
  expect(f.people.people[0].person).toMatchObject({ name: "Example, Avery", dob: "2000-01-15", hireDate: "2020-06-01", useMatch: true, sourcePages: [1, 2] });
  expect(f.people.people[0].sources.map(source => source.sourcePage)).toEqual([1, 2]);
  expect(f.people.people[1].person.useMatch).toBe(false);
  const prepared = i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(reference(f)) });
  expect(prepared.children.map(child => child.roster.rows[0])).toEqual([
    { eid: "10000001", ppsEid: "000012345", separationDate: "2024-01-01", action: "TER" },
    { eid: "10000002", ppsEid: "000012345", separationDate: "2024-01-01", action: "TER" },
  ]);
  assert.ok(prepared.reference);
  expect(prepared.reference.snapshot).toMatchObject({ version: 8 });
  expect(prepared.reference.snapshot.rows[0].matches[0]).toMatchObject({ sheetId: "history", rowId: "history-10000001" });
});
it("merges matching approved sections across PDFs and refuses contradictory person facts or source membership", () => {
  const f = fixture(), first = f.selection.sources[0];
  const other = i9ApprovedSource(3, [{ eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" }]);
  const request = I9CheckStartInput.parse({ ...f.request, documents: [f.request.documents[0], other.requestDocument] });
  const people = i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [first, other.source] } });
  expect(people.people).toHaveLength(1);
  expect(people.people[0].sources).toHaveLength(3);
  expect(people.people[0].person.sourcePages).toEqual([1, 2]);
  const contradicts = i9ApprovedSource(4, [{ eid: "10000001", kind: "i9-section1", dob: "01/15/2001" }]);
  expect(() => i9CheckApprovedPeople({ request: { ...request, documents: [request.documents[0], contradicts.requestDocument] },
    selection: { state: "ready", sources: [first, contradicts.source] } })).toThrow("i9-check-contradictory-person-fields");
  expect(() => i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [first, first] } })).toThrow();
  expect(() => i9CheckApprovedPeople({ request, selection: { state: "refused", code: "OCR_REVIEW_REFUSED" } })).toThrow();
});
it("retains unapproved and incomplete pages individually without using names as identities", () => {
  const f = fixture();
  const extra = i9ApprovedSource(3, [
    { eid: "10000003", kind: "i9-section2", hireDate: "06/01/2020" },
    { eid: "10000003", kind: "i9-section1" },
    { eid: "10000003", kind: "i9-section1", failed: true },
  ]);
  const [selected] = extra.source.snapshot.records;
  const snapshot = OcrApprovedSnapshotSchema.parse({ ...extra.source.snapshot, selectedRecordIds: [selected.recordId], records: [selected] });
  const request = { ...f.request, documents: [...f.request.documents, extra.requestDocument] };
  const people = i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [...f.selection.sources, { ...extra.source, snapshot }] } });
  expect(people.people.map(person => person.eid)).toEqual(["10000001", "10000002"]);
  expect(people.heldPages.map(({ state, source }) => [state, source.sourcePage, source.section])).toEqual([
    ["unresolved-identity", 2, "i9-section1"], ["failed", 3, null], ["incomplete-section", 1, "i9-section2"],
  ]);
  for (const { source } of people.heldPages) expect(source).toMatchObject({
    documentId: extra.requestDocument.document.id, documentSha256: extra.requestDocument.document.sha256, snapshotId: snapshot.snapshotId,
  });
  const input = settledBatch();
  const prepared = i9CheckPersonRequests({ request, people, reference: retainedRead(reference(f)) });
  const partial = ReadI9CheckRows.input.parse({ ...input, prepared });
  expect(i9CheckPersonAccounting(partial)).toMatchObject({ state: "partial", verifiedCount: 2, refusedCount: 0,
    heldPages: people.heldPages, rosterVersions: [{ libraryId: "action-history", sheetId: "history", version: 8 }] });
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});

it("retains a batch with only held pages without a roster read or person outcome", () => {
  const partial = i9ApprovedSource(5, [{ eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" }]);
  const request = I9CheckStartInput.parse({ documents: [partial.requestDocument], asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  const people = i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [partial.source] } });
  const prepared = i9CheckPersonRequests({ request, people, reference: undefined });
  expect(prepared.children).toEqual([]);
  const input = ReadI9CheckRows.input.parse({ batchKey: i9CheckStartMatchKey(request), prepared, outcomes: [] });
  expect(i9CheckPersonAccounting(input)).toMatchObject({ state: "partial", personCount: 0, rosterVersions: [],
    heldPages: [{ state: "incomplete-section", source: { sourcePage: 1, section: "i9-section2" } }] });
  expect(() => i9CheckBatchRows(input)).toThrow("i9-check-person-checks-incomplete");
});

it("retains distinct OCR dispositions and child references for every original page", () => {
  const f = i9ApprovedSource(6, [
    { eid: "10000001", kind: "i9-section1", dob: "01/15/2000" },
    { eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" },
    { eid: "10000001", kind: "i9-section1", unnamed: true },
    { eid: "10000001", kind: "blank" },
    { eid: "10000001", kind: "unrelated" },
    { eid: "10000001", kind: "oath" },
    { eid: "10000001", kind: "boilerplate" },
    { eid: "10000001", kind: "i9-section1", failed: true },
    { eid: "10000001", kind: "i9-section2", unread: "blocked" },
    { eid: "10000001", kind: "i9-section2", unread: "cancelled" },
    { eid: "10000001", kind: "i9-section2", unnamed: true },
    { eid: "10000001", kind: "blank" },
  ]);
  const request = I9CheckStartInput.parse({ documents: [f.requestDocument], asOf: "2026-11-01", reviewerName: "Example Reviewer" });
  const { review } = f.source, outcomes = review.accounting.outcomes.slice(0, -1);
  const selection = { state: "ready" as const, sources: [
    { ...f.source, review: { ...review, accounting: { ...review.accounting, formType: "i9" as const, outcomes } } },
  ] };
  const people = i9CheckApprovedPeople({ request, selection });
  expect(people.people.map(person => person.eid)).toEqual(["10000001"]);
  expect(review.grouping.unidentified).toEqual([3, 11]);
  expect(people.heldPages.map(({ state, source }) => [source.sourcePage, state, source.disposition, source.pageKind])).toEqual([
    [3, "unresolved-identity", "record", "i9-section1"],
    [4, "ignored", "blank", "blank"],
    [5, "ignored", "unrelated", "unrelated"],
    [6, "ignored", "wrong-form", "oath"],
    [7, "ignored", "boilerplate", "boilerplate"],
    [8, "failed", "failed", null],
    [9, "blocked", "blocked", null],
    [10, "cancelled", "cancelled", null],
    [11, "unresolved-identity", "record", "i9-section2"],
    [12, "missing", "missing", null],
  ]);
  const sources = [...people.people[0].sources, ...people.heldPages.map(page => page.source)];
  expect(sources.map(source => source.sourcePage)).toEqual(review.accounting.manifest.pages.map(page => page.sourcePage));
  expect(sources.map(source => source.child)).toEqual([...outcomes, null]);
  expect(sources[2].recordId).toBe(review.records[2].recordId);
  expect(sources[10].recordId).toBe(review.records[3].recordId);
  expect(sources.every(source => source.snapshotId === f.source.snapshot.snapshotId && source.reviewDigest === f.source.snapshot.reviewDigest)).toBe(true);
  expect(() => i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [{
    ...f.source, review: { ...review, accounting: { ...review.accounting, formType: "i9", outcomes: outcomes.toReversed() } },
  }] } })).toThrow("i9-check-page-child-mismatch");
});

it("settles both authorized children when a searchable approved identity is missing from the captured roster", () => {
  const f = fixture(), facts = reference(f);
  const missing = { ...facts, snapshot: { ...facts.snapshot, rows: [
    { key: facts.snapshot.rows[0].key, state: "missing" as const, matches: [] }, facts.snapshot.rows[1],
  ] } };
  const prepared = i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(missing) });
  expect(prepared.people.map(person => person.eid)).toEqual(["10000001", "10000002"]);
  expect(prepared.children.map(child => child.roster.rows[0]?.eid)).toEqual([undefined, "10000002"]);
  expect(prepared.children[0]).toMatchObject({ person: { useMatch: true }, roster: { rows: [] } });
  expect(prepared.people.map(person => person.sources)).toEqual(f.people.people.map(person => person.sources));
  expect(prepared.heldPages).toEqual(f.people.people[0].sources.map(source => ({ state: "unresolved-identity", reason: "missing-roster-row", source })));
  expect(prepared.reference?.snapshot.rows.map(row => [row.key, row.state])).toEqual([["10000001", "missing"], ["10000002", "matched"]]);
  const outcomes = prepared.children.map((child, index) => ({ state: "done" as const, itemId: deriveItemId("i9-check", i9CheckMatchKey(child)),
    runId: `00000000-0000-4000-8000-${String(index + 900).padStart(12, "0")}`,
    output: i9RetentionRow({ input: child, initial: { status: "found", eid: prepared.people[index].eid, name: child.person.name } }) }));
  expect(outcomes[0].output.row).toMatchObject({ action: "", notes: "No roster separation date; review manually.", foundInUcpath: "Yes" });
  const input = ReadI9CheckRows.input.parse({ batchKey: i9CheckStartMatchKey(f.request), prepared, outcomes });
  const accounting = i9CheckPersonAccounting(input);
  expect(accounting).toMatchObject({ state: "partial", personCount: 2, verifiedCount: 2, refusedCount: 0,
    rosterVersions: [{ libraryId: "action-history", sheetId: "history", version: 8 }] });
  expect(accounting.people[0]).toEqual({ state: "verified", eid: "10000001", sources: prepared.people[0].sources,
    runId: outcomes[0].runId, result: outcomes[0].output });
  expect(accounting.people[1]).toEqual({ state: "verified", eid: "10000002", sources: prepared.people[1].sources,
    runId: outcomes[1].runId, result: outcomes[1].output });
  expect(accounting.heldPages).toEqual(prepared.heldPages);
  expect(() => I9CheckAccountingSchema.parse({ ...accounting, heldPages: accounting.heldPages.map(page => ({ state: page.state, source: page.source })) })).toThrow();
  expect(() => i9CheckBatchRows(input)).toThrow("i9-check-person-checks-incomplete");
});

it("checks the approved name and hire date against UCPath when the captured roster is empty", () => {
  const f = fixture(), facts = reference(f);
  const missing = { ...facts, snapshot: { ...facts.snapshot, rows: facts.snapshot.rows.map(({ key }) =>
    ({ key, state: "missing" as const, matches: [] })) } };
  const prepared = i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(missing) });
  expect(prepared.people).toEqual(f.people.people);
  expect(prepared.children.map(child => child.roster.rows)).toEqual([[], []]);
  const child = prepared.children[1], person = prepared.people[1];
  expect(child.person).toEqual({ name: "Example, Blair", firstName: "Blair", lastName: "Example",
    useMatch: false, hireDate: "2020-06-01", sourcePages: [1, 2] });
  const input = settledBatch();
  const outcomes = prepared.children.map((child, index) => ({ ...input.outcomes[index], output: i9RetentionRow({
    input: child, initial: { status: "not-found", candidateCount: 0 },
    candidates: [{ emplId: prepared.people[index].eid, name: child.person.name, hireDate: "06/08/2020" }],
  }) }));
  const partial = ReadI9CheckRows.input.parse({ ...input, prepared, outcomes });
  const accounting = i9CheckPersonAccounting(partial);
  const { output } = outcomes[1];
  expect(output.row).toMatchObject({ foundInUcpath: "Yes", separationDate: "", action: "" });
  expect(accounting.people[1]).toEqual({ state: "verified", eid: person.eid, sources: person.sources, runId: outcomes[1].runId, result: output });
  expect(accounting).toMatchObject({ state: "partial", verifiedCount: 2,
    rosterVersions: [{ libraryId: "action-history", sheetId: "history", version: 8 }] });
  expect(accounting.heldPages).toEqual(f.people.people.flatMap(person =>
    person.sources.map(source => ({ state: "unresolved-identity", reason: "missing-roster-row", source }))));
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});

it("rejects roster membership, malformed dates and missing fields rather than inventing retention facts", () => {
  const f = fixture(), facts = reference(f);
  expect(() => i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead({ ...facts, snapshot: { ...facts.snapshot, rows: facts.snapshot.rows.toReversed() } }) })).toThrow("reference must retain exact keys, fields and row membership");
  for (const field of ["eid", "ppsEid", "separationDate", "roster.action"]) {
    const rows = facts.snapshot.rows.map(row => ({ ...row, matches: row.matches.map(match => ({ ...match, values: match.values.filter(cell => cell.fieldId !== field) })) }));
    expect(() => i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead({ ...facts, snapshot: { ...facts.snapshot, rows } }) })).toThrow("reference must retain exact keys, fields and row membership");
  }
  const rows = facts.snapshot.rows.map(row => ({ ...row, matches: row.matches.map(match => ({ ...match, values: match.values.map(cell => cell.fieldId === "separationDate" ? { ...cell, value: "invalid" } : cell) })) }));
  expect(() => i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead({ ...facts, snapshot: { ...facts.snapshot, rows } }) })).toThrow("i9-check-roster-date-invalid");
});
it("accepts exact numeric spreadsheet IDs while preserving text IDs and refusing fractional IDs", () => {
  const f = fixture(), facts = reference(f);
  const numeric = (pps: number) => ({ ...facts, snapshot: { ...facts.snapshot, rows: facts.snapshot.rows.map(row => ({ ...row, matches: row.matches.map(match => ({ ...match,
    values: match.values.map(cell => cell.fieldId === "eid" ? { ...cell, value: Number(row.key) } : cell.fieldId === "ppsEid" ? { ...cell, value: pps } : cell),
  })) })) } });
  expect(i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(numeric(12345)) })
    .children.map(child => child.roster.rows[0].ppsEid)).toEqual(["12345", "12345"]);
  expect(() => i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(numeric(12345.5)) })).toThrow();
});
function settledBatch() {
  const f = fixture(), prepared = i9CheckPersonRequests({ request: f.request, people: f.people, reference: retainedRead(reference(f)) });
  const outcomes = prepared.children.map((child, index) => ({ state: "done", itemId: deriveItemId("i9-check", i9CheckMatchKey(child)),
    runId: `00000000-0000-4000-8000-${String(index + 900).padStart(12, "0")}`,
    output: i9RetentionRow({ input: child, initial: { status: "found", eid: prepared.people[index].eid, name: child.person.name } }),
  }));
  return ReadI9CheckRows.input.parse({ batchKey: i9CheckStartMatchKey(f.request), prepared, outcomes });
}
it("accounts for pages outside the form without blocking complete publication", () => {
  const f = fixture(), input = settledBatch();
  const extra = i9ApprovedSource(7, [{ eid: "10000001", kind: "i9-section2", hireDate: "06/01/2020" }, { eid: "10000001", kind: "blank" }]);
  const request = { ...f.request, documents: [...f.request.documents, extra.requestDocument] };
  const people = i9CheckApprovedPeople({ request, selection: { state: "ready", sources: [...f.selection.sources, extra.source] } });
  const prepared = i9CheckPersonRequests({ request, people, reference: retainedRead(reference(f)) });
  const complete = { ...input, batchKey: i9CheckStartMatchKey(request), prepared };
  expect(i9CheckPersonAccounting(complete)).toMatchObject({ state: "complete", verifiedCount: 2,
    heldPages: [{ state: "ignored", source: { sourcePage: 2, disposition: "blank" } }] });
  expect(i9CheckBatchRows(complete).tracker.rows).toHaveLength(2);
});
it("accounts for every person child and refuses failed, foreign, reordered or mismatched employee outcomes", () => {
  const input = settledBatch();
  const rows = i9CheckBatchRows(input);
  expect(rows.personCount).toBe(2);
  expect(rows.tracker.rows.map(row => row.action)).toEqual(["Keep", "Keep"]);
  expect(JSON.stringify(rows.tracker)).not.toContain("dateOfBirth");
  expect(() => i9CheckBatchRows({ ...input, outcomes: input.outcomes.slice(1) })).toThrow("i9-check-child-membership-mismatch");
  expect(() => i9CheckBatchRows({ ...input, outcomes: input.outcomes.toReversed() })).toThrow("i9-check-child-result-mismatch");
  const failed = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ state: "failed", itemId: input.outcomes[0].itemId, runId: input.outcomes[0].runId,
    failureId: "00000000-0000-4000-8000-000000000999" }, input.outcomes[1]] });
  expect(() => i9CheckBatchRows(failed)).toThrow("i9-check-person-checks-incomplete");
  expect(() => i9CheckBatchRows(ReadI9CheckRows.input.parse({ ...failed, outcomes: [{ ...failed.outcomes[0], itemId: input.outcomes[1].itemId }, input.outcomes[1]] })))
    .toThrow("i9-check-child-result-mismatch");
  const first = input.outcomes[0];
  if (first.state !== "done") throw new Error("Missing completed fixture child");
  for (const altered of [
    { ...first, itemId: input.outcomes[1].itemId },
    { ...first, output: { ...first.output, row: { ...first.output.row, recordId: "foreign" } } },
  ]) expect(() => i9CheckBatchRows(ReadI9CheckRows.input.parse({ ...input, outcomes: [altered, input.outcomes[1]] }))).toThrow("i9-check-child-result-mismatch");
  for (const altered of [
    { ...first, output: { ...first.output, identity: { status: "found", eid: "10000002", name: "Foreign Person" } } },
    { ...first, output: { ...first.output, row: { ...first.output.row, ucpathEmplId: "10000002" } } },
    { ...first, output: { ...first.output, row: { ...first.output.row, foundInUcpath: "Not found in UCPath" } } },
  ]) expect(() => ReadI9CheckRows.input.parse({ ...input, outcomes: [altered, input.outcomes[1]] }))
    .toThrow("The retention row must agree with the UCPath identity outcome");
});
function settledPair() {
  const input = settledBatch(), [first, second] = input.outcomes;
  if (first?.state !== "done" || second?.state !== "done") throw new Error("Missing completed fixture children");
  return { input, first, second };
}
it("retains a completed UCPath no-match as refused evidence and blocks batch publication", () => {
  const { input, first, second } = settledPair(), { prepared } = input;
  const output = i9RetentionRow({ input: prepared.children[0], initial: { status: "not-found", candidateCount: 0 },
    candidates: i9EmploymentCandidates(i9Search([])).candidates });
  expect(output.identity).toEqual({ status: "not-found", candidateCount: 0 });
  expect(output.row).toMatchObject({ foundInUcpath: "Not found in UCPath", action: "", notes: "No UCPath match; review manually." });
  const partial = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ ...first, output }, second] });
  const accounting = i9CheckPersonAccounting(partial), complete = i9CheckPersonAccounting(input);
  expect(accounting).toEqual({ ...complete, state: "partial", personCount: 2, verifiedCount: 1, refusedCount: 1, people: [
    { state: "refused", eid: prepared.people[0].eid, sources: prepared.people[0].sources, outcome: "not-found", runId: first.runId },
    complete.people[1],
  ] });
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});
it("refuses a completed lookup for a different employee and retains the verified sibling", () => {
  const { input, first, second } = settledPair(), { prepared } = input;
  const output = i9RetentionRow({ input: prepared.children[0],
    initial: { status: "found", eid: prepared.people[1].eid, name: prepared.children[0].person.name } });
  expect(output.row).toMatchObject({ ucpathEmplId: prepared.people[1].eid, action: "" });
  const partial = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ ...first, output }, second] });
  expect(i9CheckPersonAccounting(partial)).toEqual({
    ...i9CheckPersonAccounting(input), state: "partial", verifiedCount: 1, refusedCount: 1,
    people: [
      { state: "refused", eid: prepared.people[0].eid, sources: prepared.people[0].sources, outcome: "identity-conflict", runId: first.runId },
      { state: "verified", eid: prepared.people[1].eid, sources: prepared.people[1].sources, runId: second.runId, result: second.output },
    ],
  });
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});
it.each([
  { state: "failed", failureId: "00000000-0000-4000-8000-000000000999" },
  { state: "cancelled", reason: "operator cancelled", cancelledBy: "operator" },
  { state: "blocked", failureId: "00000000-0000-4000-8000-000000000998", reason: "child-failed" },
])("accounts for a $state person check as refused, keeps the verified sibling intact and refuses the results batch", refusal => {
  const { input, first, second } = settledPair(), complete = i9CheckPersonAccounting(input);
  const partial = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ ...refusal, itemId: first.itemId, runId: first.runId }, second] });
  const accounting = i9CheckPersonAccounting(partial);
  expect(accounting).toMatchObject({ state: "partial", personCount: 2, verifiedCount: 1, refusedCount: 1 });
  expect(accounting.people[0]).toEqual({ state: "refused", eid: input.prepared.people[0].eid, sources: input.prepared.people[0].sources,
    outcome: refusal.state, runId: first.runId });
  expect(accounting.people[1]).toEqual({ state: "verified", eid: input.prepared.people[1].eid, sources: input.prepared.people[1].sources,
    runId: second.runId, result: second.output });
  expect(accounting.people[1]).toEqual(complete.people[1]);
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});
it("refuses an ambiguous completed lookup without retaining a retention result", () => {
  const { input, first, second } = settledPair();
  const output = i9RetentionRow({ input: input.prepared.children[0],
    initial: { status: "ambiguous", candidateCount: 2, candidateEids: input.prepared.people.map(person => person.eid), reason: "multiple-matches" },
    candidates: [] });
  const partial = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ ...first, output }, second] });
  const accounting = i9CheckPersonAccounting(partial);
  expect(accounting.people[0]).toEqual({ state: "refused", eid: "10000001", sources: input.prepared.people[0].sources,
    outcome: "ambiguous", runId: first.runId });
  expect(accounting.people[1]).toMatchObject({ state: "verified", result: second.output });
  expect(() => i9CheckBatchRows(partial)).toThrow("i9-check-person-checks-incomplete");
});

it("accounts for a complete batch after a retried person check and refuses foreign or miscounted accounting", () => {
  const { input, first, second } = settledPair(), complete = i9CheckPersonAccounting(input);
  expect(complete).toMatchObject({ state: "complete", personCount: 2, verifiedCount: 2, refusedCount: 0 });
  expect(complete.people.map(person => [person.state, person.runId])).toEqual([["verified", first.runId], ["verified", second.runId]]);
  const retryRunId = "00000000-0000-4000-8000-000000000903";
  const retried = ReadI9CheckRows.input.parse({ ...input, outcomes: [{ ...first, runId: retryRunId }, second] });
  expect(i9CheckPersonAccounting(retried)).toEqual({
    ...complete, people: [{ ...complete.people[0], runId: retryRunId }, complete.people[1]],
  });
  expect(i9CheckBatchRows(retried).tracker.rows).toHaveLength(2);
  expect(() => i9CheckPersonAccounting({ ...input, outcomes: [second, second] })).toThrow("i9-check-child-result-mismatch");
  expect(() => I9CheckAccountingSchema.parse({ ...complete, people: [complete.people[0], complete.people[0]] })).toThrow();
  expect(() => I9CheckAccountingSchema.parse({ ...complete, state: "partial" })).toThrow();
  expect(() => I9CheckAccountingSchema.parse({ ...complete, verifiedCount: 1, refusedCount: 1 })).toThrow();
});
