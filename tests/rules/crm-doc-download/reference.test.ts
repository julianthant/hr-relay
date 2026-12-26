import assert from "node:assert/strict";
import { it } from "vitest";
import { CrmDownloadedPeopleSchema } from "../../../src/models/systems/crm/documents.js";
import { CrmDocumentRowsSchema, CrmDocumentRowChoiceSchema } from "../../../src/models/workflows/crm-doc-download/read-document-rows.js";
import { crmRowBindings, bindCrmWorksheetPeople, crmDocumentReferenceKeys, resolveCrmDocumentRows } from "../../../src/rules/crm-doc-download/reference.js";
import { CRM_DOCUMENT_RECORDS_FIXTURE as records, crmDocumentReferenceFixture as reference } from "../../support/fixtures/crm-doc-download.js";

const digest = "a".repeat(64);
function rowsOf(value: ReturnType<typeof reference>) {
  return resolveCrmDocumentRows(records, [{ referenceDigest: digest, reference: value }]);
}

it("resolves an EID-learned email and mixed batch to only their exact worksheet rows and reference names", () => {
  assert.deepEqual(crmDocumentReferenceKeys(records), ["one@example.test", "two@example.test", "other@example.test"]);
  const resolved = rowsOf(reference());
  assert.deepEqual(resolved.map(person => person.resolution.state), ["resolved", "resolved"]);
  assert.deepEqual(resolved.map(person => person.resolution.state === "resolved" ? person.resolution.selected.row : null), [
    { referenceDigest: digest, worksheetId: "july", worksheetName: "July 6", rowId: "row-0", names: { legalName: { firstName: "Legal", lastName: "Fixture", middleName: "" }, livedName: null } },
    { referenceDigest: digest, worksheetId: "july", worksheetName: "July 6", rowId: "row-1", names: { legalName: { firstName: "Second", lastName: "Fixture", middleName: "" }, livedName: null } },
  ]);
});

it("collapses agreeing worksheet rows and keeps missing, conflicting or alternative-email matches unresolved", () => {
  const missing = reference(); missing.snapshot.rows[0] = { key: "one@example.test", state: "missing", matches: [] };
  assert.deepEqual(rowsOf(missing)[0]?.resolution, { state: "resolve-required", reason: "row-missing", candidates: [] });
  const duplicate = reference(), row = duplicate.snapshot.rows[0]; assert.ok(row?.matches[0]);
  const first = row.matches[0];
  row.state = "ambiguous"; row.matches.push({ ...first, sheetId: "july", rowId: "duplicate" });
  const resolved = rowsOf(duplicate)[0]?.resolution;
  assert.equal(resolved?.state, "resolved");
  assert.equal(resolved.selected.row.worksheetId, "july");
  row.matches[1] = { ...row.matches[1], values: { ...first.values, firstName: "Different" } };
  const ambiguous = rowsOf(duplicate)[0]?.resolution;
  assert.equal(ambiguous?.state, "resolve-required");
  assert.equal(ambiguous?.state === "resolve-required" && ambiguous.candidates.length, 2);
  const alternative = reference(), other = alternative.snapshot.rows[2], source = alternative.snapshot.rows[1]?.matches[0]; assert.ok(other && source);
  other.state = "matched"; other.matches.push({ ...source, rowId: "alternative", values: { ...source.values, email: other.key } });
  assert.equal(rowsOf(alternative)[1]?.resolution.state, "resolve-required");
});

it("refuses unverified identities, absent verified email, missing names and foreign or repeated membership", () => {
  const first = records.records[0]; assert.ok(first);
  for (const identity of [{ ...first.identity, eid: "10000009" }, { ...first.identity, workEmail: null }]) {
    assert.throws(() => crmDocumentReferenceKeys({ records: [{ ...first, identity }] }));
  }
  for (const change of ["name", "foreign", "duplicate", "key"] as const) {
    const value = reference(), row = value.snapshot.rows[0], match = row?.matches[0]; assert.ok(row && match);
    if (change === "name") match.values.firstName = null;
    if (change === "foreign") match.sheetId = "foreign";
    if (change === "duplicate") { row.state = "ambiguous"; row.matches.push({ ...match }); }
    if (change === "key") match.values.email = "foreign@example.test";
    assert.throws(() => rowsOf(value));
  }
});

it("binds each downloaded identity to its retained row and refuses swapped PDFs or fabricated row choices", () => {
  const downloads = CrmDownloadedPeopleSchema.parse({ people: records.records.map(person => ({ ...person, totalDocuments: 1,
    documents: [{ index: 0, fileName: "Signed Offer Letter.pdf", artifact: {
      id: "11111111-1111-4111-8111-111111111111", sha256: "a".repeat(64), bytes: 10, mediaType: "application/pdf",
    } }],
  })) });
  const value = reference(), first = value.snapshot.rows[0], match = first?.matches[0]; assert.ok(first && match);
  first.state = "ambiguous"; first.matches.push({ ...match, sheetId: "july", rowId: "operator-choice", values: { ...match.values, firstName: "Other" } });
  const rows = CrmDocumentRowsSchema.parse({ referenceDigest: digest, sourceDigests: [digest], state: "resolve-required", people: rowsOf(value) });
  assert.throws(() => bindCrmWorksheetPeople(downloads, rows));
  const choice = CrmDocumentRowChoiceSchema.parse({ ...rows, state: "resolved", decision: "selected", people: rows.people.map(person => {
    if (person.resolution.state === "resolved") return person;
    const selected = person.resolution.candidates[1]; assert.ok(selected);
    return { ...person, resolution: { state: "resolved", selected } };
  }) });
  const people = bindCrmWorksheetPeople(downloads, rows, choice);
  assert.deepEqual(people.map(person => [person.identity.recordId, person.reference.referenceDigest, person.reference.worksheetId, person.reference.rowId]), [
    ["one", digest, "july", "operator-choice"], ["two", digest, "july", "row-1"],
  ]);
  assert.throws(() => bindCrmWorksheetPeople({ people: downloads.people.toReversed() }, rows, choice));
  assert.throws(() => bindCrmWorksheetPeople(downloads, rows, { ...choice, referenceDigest: "b".repeat(64), sourceDigests: ["b".repeat(64)] }));
  const forged = structuredClone(choice), selected = forged.people[0]?.resolution; assert.ok(selected?.state === "resolved");
  selected.selected.row.names.legalName.firstName = "Invented";
  assert.throws(() => bindCrmWorksheetPeople(downloads, rows, forged));
  selected.selected.row.rowId = "foreign";
  assert.throws(() => bindCrmWorksheetPeople(downloads, rows, forged));
});

it("offers a same-email row with a blank first name beside its valid counterpart and packages only a valid choice", () => {
  const downloads = CrmDownloadedPeopleSchema.parse({ people: records.records.map(person => ({ ...person, totalDocuments: 1,
    documents: [{ index: 0, fileName: "Signed Offer Letter.pdf", artifact: {
      id: "11111111-1111-4111-8111-111111111111", sha256: "a".repeat(64), bytes: 10, mediaType: "application/pdf",
    } }],
  })) });
  const value = reference(), first = value.snapshot.rows[0], match = first?.matches[0]; assert.ok(first && match);
  first.state = "ambiguous"; first.matches.push({ ...match, sheetId: "july", rowId: "blank-name", values: { ...match.values, firstName: null } });
  const rows = CrmDocumentRowsSchema.parse({ referenceDigest: digest, sourceDigests: [digest], state: "resolve-required", people: rowsOf(value) });
  const pending = rows.people[0]?.resolution; assert.ok(pending?.state === "resolve-required");
  assert.deepEqual(pending.candidates.map(candidate => [candidate.row.rowId, candidate.row.names.legalName.firstName]), [["row-0", "Legal"], ["blank-name", null]]);
  const choose = (index: number) => ({ ...rows, state: "resolved", decision: "selected", people: rows.people.map(person =>
    person.resolution.state === "resolved" ? person : { ...person, resolution: { state: "resolved", selected: person.resolution.candidates[index] } }) });
  assert.throws(() => CrmDocumentRowChoiceSchema.parse(choose(1)));
  const people = bindCrmWorksheetPeople(downloads, rows, CrmDocumentRowChoiceSchema.parse(choose(0)));
  assert.deepEqual(people.map(person => [person.reference.rowId, person.reference.names.legalName.firstName]), [["row-0", "Legal"], ["row-1", "Second"]]);
});

it("keeps each complete source's coverage and selects one row when sources agree", () => {
  const left = reference(), right = reference();
  const shared = right.snapshot.rows[0]?.matches[0]; assert.ok(shared);
  shared.values.firstName = "Other";
  const second = left.snapshot.rows[1]; assert.ok(second); second.state = "missing"; second.matches = [];
  const people = resolveCrmDocumentRows(records, [
    { referenceDigest: digest, reference: left },
    { referenceDigest: "b".repeat(64), reference: right },
  ]);
  const ambiguous = people[0]?.resolution, covered = people[1]?.resolution;
  assert.equal(ambiguous?.state, "resolve-required"); assert.equal(covered?.state, "resolved");
  if (ambiguous?.state !== "resolve-required" || covered?.state !== "resolved") return;
  assert.deepEqual(ambiguous.candidates.map(candidate => [candidate.referenceDigest, candidate.row.names.legalName.firstName]), [
    [digest, "Legal"], ["b".repeat(64), "Other"],
  ]);
  assert.equal(covered.selected.referenceDigest, "b".repeat(64));
  assert.equal(covered.selected.row.referenceDigest, "b".repeat(64));
  assert.equal(covered.selected.row.names.legalName.firstName, "Second");
  const agreed = reference();
  const repeated = resolveCrmDocumentRows(records, [
    { referenceDigest: digest, reference: reference() },
    { referenceDigest: "b".repeat(64), reference: agreed },
  ])[0]?.resolution;
  assert.equal(repeated?.state, "resolved");
  assert.equal(repeated.selected.referenceDigest, digest);
});

it.each([[0, "download"], [1, "download"], [0, "empty"], [1, "empty"]] as const)(
  "refuses the shared roster row before excluding person %i for %s", (index, problem) => {
    const people = rowsOf(reference());
    const [first, second] = people;
    assert.ok(first && second);
    second.resolution = first.resolution;
    const rows = CrmDocumentRowsSchema.parse({ referenceDigest: digest, sourceDigests: [digest], state: "resolved", people });
    const downloads = CrmDownloadedPeopleSchema.parse({ people: records.records.map((person, position) => index === position
      ? { ...person, problem, documents: [] }
      : { ...person, totalDocuments: 1, documents: [{ index: 0, fileName: "Offer.pdf", artifact: {
        id: "11111111-1111-4111-8111-111111111111", sha256: "a".repeat(64), bytes: 10, mediaType: "application/pdf",
      } }] }) });
    assert.throws(() => bindCrmWorksheetPeople(downloads, rows), /repeats a reference row/u);
  });

it("requires a fresh choice when the failed person's only remaining match belonged to a successful person", () => {
  const source = reference();
  const [first, second] = records.records;
  assert.ok(first && second);
  const shared = { ...second, identity: { ...second.identity, personalEmail: first.identity.workEmail } };
  const prior = rowsOf(source);
  const selected = CrmDocumentRowsSchema.parse({ state: "resolved", referenceDigest: digest, sourceDigests: [digest],
    people: prior.map(person => person.subject.value === second.subject.value ? { ...person, identity: shared.identity } : person) });
  const bindings = crmRowBindings(selected, new Map([[digest, source.snapshot.libraryId]]));
  const [one, two] = source.snapshot.rows;
  assert.ok(one && two);
  source.request.keys = [two.key, one.key];
  source.snapshot.rows = [{ ...two, state: "missing", matches: [] }, one];
  const people = resolveCrmDocumentRows({ records: [shared] }, [{ referenceDigest: "b".repeat(64), reference: source }], bindings);
  const result = CrmDocumentRowsSchema.parse({ state: "resolve-required", referenceDigest: "b".repeat(64), sourceDigests: ["b".repeat(64)], people });
  const choice = result.people[0]?.resolution;
  assert.ok(choice?.state === "resolve-required");
  assert.deepEqual(choice.candidates.map(candidate => candidate.key), [one.key]);
  const match = one.matches[0];
  assert.ok(match);
  match.values.firstName = null;
  const [changed] = CrmDocumentRowsSchema.parse({ ...result,
    people: resolveCrmDocumentRows({ records: [shared] }, [{ referenceDigest: "b".repeat(64), reference: source }], bindings) }).people;
  assert.ok(changed?.resolution.state === "resolve-required");
  const [candidate] = changed.resolution.candidates;
  assert.ok(candidate);
  assert.deepEqual(candidate.row.names.legalName, { firstName: null, lastName: "Fixture", middleName: "" });
  assert.throws(() => CrmDocumentRowChoiceSchema.parse({ ...result, state: "resolved", decision: "selected",
    people: [{ ...shared, resolution: { state: "resolved", selected: candidate } }] }));
});
