import assert from "node:assert/strict";
import { it } from "vitest";
import { correctedOcrRecord, ocrReviewCards } from "../../../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { approvalSummary } from "../../../../../src/dashboard/surfaces/run-detail/review/review-approval-model.js";
import { reviewFieldGroups } from "../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";
import { ocrReviewPageFixture } from "../../../../support/fixtures/dashboard/ocr-review.js";
import { blankOperatorOcrFields, operatorOcrRecordId, OcrReviewRevisionSchema } from "../../../../../src/models/ocr/review.js";
import { OcrOperatorPagesSchema } from "../../../../../src/models/ocr/review-record.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";

it("re-admits operator corrections without changing other answers or original source evidence", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const before = structuredClone(page), record = page.ocr.revision.records[0];
  const corrected = correctedOcrRecord(page, record.recordId, { "contact.name": "Edited Contact", "employee.employeeId": "10800000" });
  assert.equal(corrected.assertedEid, "10800000");
  assert.deepEqual(corrected.fields.answers.find(answer => answer.path === "contact.name"), {
    state: "read", path: "contact.name", raw: "Edited Contact", value: "Edited Contact", confidence: 1,
  });
  assert.deepEqual(corrected.fields.answers.filter(answer => !["contact.name", "employee.employeeId"].includes(answer.path)),
    record.fields.answers.filter(answer => !["contact.name", "employee.employeeId"].includes(answer.path)));
  assert.notEqual(corrected.fields.answersFingerprint, record.fields.answersFingerprint);
  assert.deepEqual(page, before);
  const invalid = correctedOcrRecord(page, record.recordId, { "employee.employeeId": "123" });
  assert.equal(invalid.assertedEid, null);
  assert.equal(invalid.fields.answers.find(answer => answer.path === "employee.employeeId")?.state, "unreadable");
  assert.throws(() => correctedOcrRecord(page, record.recordId, { "foreign.field": "forged" }), /RUN_REVIEW_FIELD_UNAVAILABLE/u);
  assert.throws(() => correctedOcrRecord(page, "foreign-record", {}), /RUN_REVIEW_SOURCE_UNAVAILABLE/u);
});

it("keeps source identity stable across revisions and maps drafts without changing persisted fields", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const record = page.ocr.revision.records[0];
  const url = (runId: string, revision: number, sourcePage: number) => `/runs/${runId}/pages/${sourcePage}?revision=${revision}`;
  const original = ocrReviewCards(page, url);
  const edited = ocrReviewCards(page, url, { [record.recordId]: { "contact.name": "Unsaved" } });
  assert.equal(edited[0].record.fields.find(field => field.key === "contact.name")?.value, "Unsaved");
  const answer = record.fields.answers.find(answer => answer.path === "contact.name"); assert.ok(answer?.state === "read");
  assert.equal(original[0].record.fields.find(field => field.key === "contact.name")?.value, String(answer.value));
  const next = ocrReviewCards(ocrReviewPageFixture(page.runId, 2), url);
  assert.equal(next[0].pages[0].identity, original[0].pages[0].identity);
  assert.notEqual(next[0].pages[0].imageUrl, original[0].pages[0].imageUrl);
  assert.equal(original[0].record.fields.find(field => field.key === "contact.relationship")?.kind, "relationship");
  assert.deepEqual(reviewFieldGroups(original[0].record).map(group => [group.title, group.fields.map(field => field.key)]), [
    ["Employee", ["employee.employeeId", "employee.name", "employee.dateCompleted", "employee.address1", "employee.city", "employee.state", "employee.postalCode", "employee.cellPhone", "employee.homePhone"]],
    ["Emergency Information", ["contact.name", "contact.relationship", "contact.cellPhone", "contact.homePhone", "contact.workPhone", "contact.address1", "contact.city", "contact.state", "contact.postalCode"]],
    ["Reviewed contact address", ["contactAddress.kind", "contactAddress.fields.address1", "contactAddress.fields.address2",
      "contactAddress.fields.city", "contactAddress.fields.state", "contactAddress.fields.postalCode", "contactAddress.fields.country"]],
  ]);
  assert.equal(original[0].record.fields.find(field => field.key === "employee.dateCompleted")?.label, "Date Completed");
  assert.equal(original[0].record.fields.some(field => field.key.includes("pid")), false);
});

it("projects operator-added provenance and original page choices without inventing an extracted original", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const previous = page.ocr.revision, commandId = "00000000-0000-4000-8000-000000000905";
  const pages = OcrOperatorPagesSchema.parse([{ pageKind: "emergency-contact", sourcePage: 1 }]);
  const manual = { recordId: operatorOcrRecordId(previous.seed, commandId), assertedEid: null, discarded: true,
    provenance: { kind: "operator-added", commandId, createdAt: previous.createdAt, pages },
    fields: blankOperatorOcrFields(previous.seed, pages, previous.createdAt) };
  page.ocr.revision = OcrReviewRevisionSchema.parse({ ...previous, revision: 2, id: `${previous.sourceRunId}#2`,
    origin: { kind: "command", commandId }, records: [...previous.records, manual] });
  const card = ocrReviewCards(page, (_id, _revision, page) => `/source/${page}`).at(-1); assert.ok(card);
  assert.equal(card.record.manualEntry, true); assert.equal(card.record.selected, false);
  assert.equal(card.original, undefined); assert.ok(card.record.warnings.includes("Operator-added record"));
  assert.equal(new Set(card.record.warnings).size, card.record.warnings.length);
  assert.deepEqual(card.pages.map(page => page.page), [1, 2]);
  const correction = correctedOcrRecord(page, manual.recordId, { sourcePage: "2", "employee.name": "Example, Manual",
    "contactAddress.kind": "same-as-employee", "contactAddress.fields.country": "Canada", "contactAddress.fields.address2": "Unit 2" });
  assert.deepEqual(correction.pages, [{ pageKind: "emergency-contact", sourcePage: 2 }]);
  assert.equal(correction.assertedEid, null);
  assert.deepEqual(correction.contactAddress, { kind: "same-as-employee", fields: { address1: null, address2: "Unit 2", city: null, state: null, postalCode: null, country: "Canada" } });
  assert.throws(() => correctedOcrRecord(page, manual.recordId, { sourcePage: "99" }), /ocr-operator-record-source-invalid/u);
  assert.throws(() => correctedOcrRecord(page, previous.records[0].recordId, { sourcePage: "2" }), /RUN_REVIEW_FIELD_UNAVAILABLE/u);
});

it("names why an unasserted record's identity is not confirmed and lists it as a blocker", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const cards = ocrReviewCards(page, (_id, _revision, source) => `/source/${source}`);
  const [first] = cards; assert.ok(first);
  assert.equal(first.record.unconfirmed, "Not looked up");
  assert.deepEqual(first.record.blockers?.slice(0, 1), ["Not looked up"]);
  const asserted = structuredClone(page);
  asserted.ocr!.revision.records[0].assertedEid = EidSchema.parse("10800000");
  asserted.ocr!.identityHolds = asserted.ocr!.identityHolds.filter(hold => hold.recordId !== asserted.ocr!.revision.records[0].recordId);
  const confirmed = ocrReviewCards(asserted, (_id, _revision, source) => `/source/${source}`)[0];
  assert.equal(confirmed.record.unconfirmed, undefined);
});

it("marks blocking and illegible answers at their field", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const { fields } = page.ocr.revision.records[0];
  const [blocking, illegible] = fields.answers.map(answer => answer.path);
  Object.assign(fields, { blockingPaths: [blocking], answers: fields.answers.map(answer => answer.path === illegible ? { state: "absent", path: illegible, reason: "illegible" } : answer) });
  const { record } = ocrReviewCards(page, () => "/source")[0];
  const problems = record.fields.filter(field => field.problem !== undefined);
  assert.deepEqual(record.warnings, []);
  assert.equal(problems.length, 2);
  assert.deepEqual(Object.fromEntries(problems.map(field => [field.key, field.problem])), { [blocking]: "Needs review", [illegible]: "Illegible" });
});

it.each(["explicit", "same-as-employee"] as const)("keeps the reviewed %s address on a phone-only correction and reopen", kind => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const record = page.ocr.revision.records[0];
  const corrected = correctedOcrRecord(page, record.recordId, { "employee.employeeId": "10800000",
    "contactAddress.kind": kind, "contactAddress.fields.address1": "1 Example Street",
    "contactAddress.fields.address2": "Unit 2", "contactAddress.fields.country": "Canada" });
  assert.deepEqual(corrected.contactAddress, { kind, fields: { address1: "1 Example Street", address2: "Unit 2", city: null, state: null, postalCode: null, country: "Canada" } });
  Object.assign(record, corrected);
  const phone = correctedOcrRecord(page, record.recordId, { "contact.cellPhone": "3105550100" });
  assert.deepEqual(phone.contactAddress, corrected.contactAddress);
  const fields = ocrReviewCards(page, () => "/source")[0].record.fields;
  assert.equal(fields.find(field => field.key === "contactAddress.kind")?.value, kind);
  assert.equal(fields.find(field => field.key === "contactAddress.fields.address2")?.value, "Unit 2");
  assert.equal(fields.find(field => field.key === "contactAddress.fields.country")?.value, "Canada");
  const switched = correctedOcrRecord(page, record.recordId, { "contactAddress.kind": kind === "explicit" ? "same-as-employee" : "explicit" });
  assert.notEqual(switched.contactAddress?.kind, kind);
  assert.deepEqual(switched.contactAddress?.fields, { address1: null, address2: null, city: null, state: null, postalCode: null, country: null });
});

it.each([
  { from: "explicit", to: "same-as-employee", initialAddress: "" },
  { from: "same-as-employee", to: "explicit", initialAddress: "1 Example Street" },
])("seeds $to from its own form before and after saving $from", ({ from, to, initialAddress }) => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const [record, other] = page.ocr.revision.records;
  other.discarded = true;
  Object.assign(record, correctedOcrRecord(page, record.recordId, { "employee.employeeId": "10800000",
    "employee.address1": "1 Example Street", "employee.city": "Example City",
    "employee.state": "CA", "employee.postalCode": "92093" }));
  const prefix = "contactAddress.fields.";
  const cardFields = (kind: string) => Object.fromEntries(ocrReviewCards(page, () => "/source", { [record.recordId]: { "contactAddress.kind": kind } })[0]
    .record.fields.filter(field => field.key.startsWith(prefix)).map(field => [field.key.slice(prefix.length), field.value]));
  const before = cardFields(to);
  const addressFrom = correctedOcrRecord(page, record.recordId, { "contactAddress.kind": from,
    "contactAddress.fields.country": "United States", "contactAddress.fields.address2": "Unit 2" });
  assert.equal(addressFrom.contactAddress?.fields.address1 ?? "", initialAddress);
  Object.assign(record, addressFrom);
  const after = cardFields(to);
  assert.deepEqual(after, before);
  const useEmployee = to === "same-as-employee";
  assert.deepEqual(after, { address1: useEmployee ? "1 Example Street" : "", address2: "", city: useEmployee ? "Example City" : "",
    state: useEmployee ? "CA" : "", postalCode: useEmployee ? "92093" : "", country: "" });
  assert.equal(cardFields(from).address1, initialAddress);
  assert.equal(cardFields(from).address2, "Unit 2");
  assert.equal(cardFields(from).country, "United States");

  const switched = correctedOcrRecord(page, record.recordId, { "contactAddress.kind": to, "contactAddress.fields.country": "United States" });
  assert.deepEqual(switched.contactAddress?.fields, { address1: after.address1 || null, address2: null, city: after.city || null,
    state: after.state || null, postalCode: after.postalCode || null, country: "United States" });
  Object.assign(record, switched);
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, useEmployee ? 1 : 0);
});

it("refuses old and contradictory address evidence until a new consistent explicit choice lands", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const [record, other] = page.ocr.revision.records;
  other.discarded = true;
  Object.assign(record, correctedOcrRecord(page, record.recordId, { "employee.employeeId": "10800000",
    "employee.address1": "1 Employee Street", "contact.address1": "2 Contact Street" }));
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, 0);
  Object.assign(record, correctedOcrRecord(page, record.recordId, { "contactAddress.kind": "same-as-employee", "contactAddress.fields.country": "Canada" }));
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, 0);
  assert.equal(ocrReviewCards(page, () => "/source")[0].record.fields.find(field => field.key === "contactAddress.kind")?.value, "");
  assert.throws(() => correctedOcrRecord(page, record.recordId, { "contactAddress.fields.address1": "2 Contact Street" }), /RUN_REVIEW_CONTACT_ADDRESS_MODE_REQUIRED/u);
  Object.assign(record, correctedOcrRecord(page, record.recordId, { "contactAddress.kind": "explicit",
    "contactAddress.fields.address1": "2 Contact Street", "contactAddress.fields.country": "Canada" }));
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, 1);
});

it.each([[" Unit   2 ", "Unit 2"], ["   ", null]] as const)("uses canonical reviewed fields for approval with Address 2 %j", (address2, expected) => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  const [record, other] = page.ocr.revision.records;
  other.discarded = true;
  const corrected = correctedOcrRecord(page, record.recordId, { "employee.employeeId": "10800000",
    "contact.address1": "2 Example Street", "contact.state": "CA", "contact.city": "Example City", "contact.postalCode": "92093",
    "contactAddress.kind": "explicit", "contactAddress.fields.address1": " 2  Example Street ",
    "contactAddress.fields.address2": address2, "contactAddress.fields.state": " California ",
    "contactAddress.fields.city": " Example  City ", "contactAddress.fields.postalCode": " 92093 ",
    "contactAddress.fields.country": " United  States " });
  assert.deepEqual(corrected.contactAddress, { kind: "explicit", fields: {
    address1: "2 Example Street", address2: expected, city: "Example City", state: "CA", postalCode: "92093", country: "United States",
  } });
  Object.assign(record, corrected);
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, 1);
});

it("keeps contact address review and corrections out of Oath records", () => {
  const page = ocrReviewPageFixture(undefined, 1, "oath");
  assert.ok(page.ocr);
  const [record, other] = page.ocr.revision.records;
  other.discarded = true;
  Object.assign(record, correctedOcrRecord(page, record.recordId, { employeeId: "10800000" }));
  const card = ocrReviewCards(page, () => "/source")[0];
  assert.equal(card.record.fields.some(field => field.kind === "contact-address-mode"), false);
  assert.equal(approvalSummary(page.ocr, {}).selectedCount, 1);
  assert.throws(() => correctedOcrRecord(page, record.recordId, { "contactAddress.kind": "explicit" }), /RUN_REVIEW_FIELD_UNAVAILABLE/u);
});

it("keeps a line of its own for a blocking answer that has no field on the card", () => {
  const page = ocrReviewPageFixture();
  assert.ok(page.ocr);
  Object.assign(page.ocr.revision.records[0].fields, { blockingPaths: ["employee.unlisted"] });
  assert.deepEqual(ocrReviewCards(page, () => "/source")[0].record.warnings, ["employee.unlisted needs review"]);
});
