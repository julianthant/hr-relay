import assert from "node:assert/strict";
import { it } from "vitest";
import { isHeading, proposalRow, proposalView, replyFacts, replyTable, replyText } from "../../../../src/dashboard/surfaces/assistant/assistant-reply-parts-model.js";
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

const row = (person: string, step: string) => [plain(`Person: ${person} · Step: ${step}`)];

it("reads a table only when every row names the same columns", () => {
  const table = replyTable([row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")]);
  assert.ok(table);
  assert.deepEqual(table.names, ["Person", "Step"]);
  assert.deepEqual(table.rows[1], [[plain("Vega, Morgan")], [plain("Verify")]]);
  assert.equal(replyFacts([row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")]), undefined);
  assert.equal(replyTable([row("Sample, Avery", "Submit"), [plain("Person: Vega, Morgan · Reason: Not found")]]), undefined);
});

it("copies every cell of a table with its column name", () => {
  assert.equal(replyText([{ kind: "bullets", items: [row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")] }]), "Person: Sample, Avery · Step: Submit\nPerson: Vega, Morgan · Step: Verify");
});

it("names a proposal by its bold label and keeps the dry-run words", () => {
  const view = (...runs: AssistantInline[]) => proposalView([text(...runs)], undefined);
  assert.deepEqual(view(plain("Dry run, saves nothing. "), bold("Start Separations")).heading, { title: "Start Separations", lead: "Dry run, saves nothing." });
  assert.equal(view(plain("Sheet New hires")).heading, undefined);
});

it("splits a proposal row at its first separator and leaves any other row whole", () => {
  assert.deepEqual(proposalRow([value("Sample, Avery"), plain(" · EID "), value("10101010")]), { name: value("Sample, Avery"), rest: [plain("EID "), value("10101010")] });
  assert.equal(proposalRow([plain("Rename the sheet")]), undefined);
  assert.equal(proposalRow([value("Sample, Avery"), plain(" is skipped")]), undefined);
});

const asked = (request: string, ...lines: string[]) => proposalView(lines.map(line => text(plain(line))), text(plain(request)));

it.each([
  { effect: "Runs for real and saves.", request: "Reply yes to save all 3, or tell me which to skip or change.", lead: "Reply yes to save all 3", rest: ", or tell me which to skip or change." },
  { effect: "Runs for real and saves.", request: "Reply yes to start this run, or tell me what to change.", lead: "Reply yes to start this run and save", rest: ", or tell me what to change." },
  { effect: "Stops before the commit: Clear Pending Terminations.", request: "Reply yes to start this dry run, or tell me what to change.", lead: "Reply yes to start this dry run", rest: ", or tell me what to change." },
  { effect: "Reads data and saves nothing.", request: "Reply yes to start, or tell me what to change.", lead: "Reply yes to start this lookup", rest: ", or tell me what to change." },
  { effect: "Reads data and saves nothing.", request: "Reply yes to start all 3, or tell me which to skip or change.", lead: "Reply yes to start all 3 lookups", rest: ", or tell me which to skip or change." },
])("says what a yes does in the request instead of a line: $lead", ({ effect, request, lead, rest }) => {
  const view = asked(request, "Runs in a hidden browser, screenshots on.", effect);
  assert.deepEqual(view.ask, { lead, rest });
  assert.deepEqual(view.shown, []);
  assert.equal(view.browser, undefined);
});

it("keeps the effect line when the request cannot name it", () => {
  const view = asked("Check 4 people? Reply yes to start.", "Runs for real and saves.");
  assert.equal(view.ask, undefined);
  assert.equal(view.shown.length, 1);
});

it.each([
  { line: "Runs in a visible browser, screenshots on.", shown: "Visible" },
  { line: "Runs in a hidden browser, screenshots off.", shown: "Hidden, no screenshots" },
])("shows the browser only when it differs from usual: $shown", ({ line, shown }) => {
  assert.deepEqual(asked("Reply yes to save all 3, or tell me which to skip or change.", line).browser, { label: "Browser", value: [plain(shown)] });
});

it("treats only fully bold text as a heading", () => {
  assert.equal(isHeading(text(bold("Next steps"))), true);
  assert.equal(isHeading(text(bold("Avery Sample"), plain(" is active."))), false);
});
