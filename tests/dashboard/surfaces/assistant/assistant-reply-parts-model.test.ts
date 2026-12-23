import assert from "node:assert/strict";
import { it } from "vitest";
import { isHeading, proposalRow, proposalTitle, replyFacts, replyRecords, requestLead } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
import type { AssistantInline } from "../../../../src/models/dashboard/assistant.js";

const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const value = (text: string): AssistantInline => ({ kind: "value", value: text });
const text = (...runs: AssistantInline[]) => ({ kind: "text" as const, runs });

it("reads a list of labelled values as facts and keeps every word", () => {
  assert.deepEqual(replyFacts([[plain("Employee ID "), value("10101010")], [plain("Department: "), bold("Housing")], [plain("Title: Coordinator")]]), [
    { label: "Employee ID", value: [value("10101010")] },
    { label: "Department", value: [bold("Housing")] },
    { label: "Title", value: [plain("Coordinator")] },
  ]);
});

it.each([
  { name: "one unlabelled item", items: [[plain("Department: Housing")], [plain("Retry the step")]] },
  { name: "a single item", items: [[plain("Department: Housing")]] },
  { name: "an empty value", items: [[plain("Department: ")], [plain("Title: Coordinator")]] },
  { name: "a clock time", items: [[plain("Started 9:31")], [plain("Ended 9:45")]] },
  { name: "a sentence that ends in a value", items: [[plain("The end date is now "), value("04/23/2031")], [plain("The start date is now "), value("04/24/2030")]] },
])("leaves $name as bullets", ({ items }) => {
  assert.equal(replyFacts(items), undefined);
});

it("reads table rows only when every row names the same columns", () => {
  const row = (person: string, step: string) => [plain(`Person: ${person} · Step: ${step}`)];
  assert.deepEqual(replyRecords([row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")])?.[1], [{ label: "Person", value: "Vega, Morgan" }, { label: "Step", value: "Verify" }]);
  assert.equal(replyFacts([row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")]), undefined);
  assert.equal(replyRecords([row("Sample, Avery", "Submit"), [plain("Person: Vega, Morgan · Reason: Not found")]]), undefined);
});

it("names a proposal by its bold label and keeps the dry-run words", () => {
  assert.deepEqual(proposalTitle(text(plain("Dry run, saves nothing. "), bold("Start Separations"))), { title: "Start Separations", lead: "Dry run, saves nothing." });
  assert.equal(proposalTitle(text(plain("Reads data and saves nothing."))), undefined);
  assert.equal(proposalTitle(undefined), undefined);
});

it("splits a proposal row at its first separator and leaves any other row whole", () => {
  assert.deepEqual(proposalRow([value("Sample, Avery"), plain(" · EID "), value("10101010")]), { name: value("Sample, Avery"), rest: [plain("EID "), value("10101010")] });
  assert.equal(proposalRow([plain("Rename the sheet")]), undefined);
  assert.equal(proposalRow([value("Sample, Avery"), plain(" is skipped")]), undefined);
});

it("marks the yes part of a request without losing a word", () => {
  const request = "Reply yes to save all 3, or tell me which to skip or change.";
  assert.deepEqual(requestLead(text(plain(request))), ["Reply yes to save all 3", ", or tell me which to skip or change."]);
  assert.equal(requestLead(text(plain("Check 4 people? Reply yes to start."))), undefined);
});

it("treats only fully bold text as a heading", () => {
  assert.equal(isHeading(text(bold("Next steps"))), true);
  assert.equal(isHeading(text(bold("Avery Sample"), plain(" is active."))), false);
});
