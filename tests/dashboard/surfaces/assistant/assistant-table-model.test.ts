import assert from "node:assert/strict";
import { it } from "vitest";
import { namedTable, replyFacts, replyTable, startedTables } from "../../../../src/dashboard/surfaces/assistant/assistant-table-model.js";
import { AssistantSessionViewSchema, type AssistantInline } from "../../../../src/models/dashboard/assistant.js";
import { RunIdSchema, type RunId } from "../../../../src/rules/identity/ids.js";

const RUN = RunIdSchema.parse("00000000-0000-4000-8000-000000000051"), OTHER = RunIdSchema.parse("00000000-0000-4000-8000-000000000052");
const plain = (text: string): AssistantInline => ({ kind: "plain", text });
const bold = (text: string): AssistantInline => ({ kind: "bold", text });
const value = (text: string): AssistantInline => ({ kind: "value", value: text });
const row = (person: string, step: string) => [plain(`Person: ${person} · Step: ${step}`)];
const target = (runId: string) => ({ kind: "run" as const, runId, day: "2026-11-26", section: "logs" as const });
const session = (runId: RunId, label: string) => ({ kind: "session" as const, runId, label, meta: "queued" });
const view = (runId: string, label: string, workflow: string) => [runId, AssistantSessionViewSchema.parse({ runId, label, workflow, target: target(runId) })] as const;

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

it("reads a labelled table only when every row names the same columns", () => {
  const items = [row("Sample, Avery", "Submit"), row("Vega, Morgan", "Verify")];
  assert.deepEqual(replyTable({ items }), { names: ["Person", "Step"], rows: [[[plain("Sample, Avery")], [plain("Submit")]], [[plain("Vega, Morgan")], [plain("Verify")]]] });
  assert.equal(replyFacts(items), undefined);
  assert.equal(replyTable({ items: [row("Sample, Avery", "Submit"), [plain("Person: Vega, Morgan · Reason: Not found")]] }), undefined);
});

it("names the columns of a list of people and leaves a missing value empty", () => {
  assert.deepEqual(namedTable([[value("Sample, Avery"), plain(" · EID "), value("10101010")], [value("Vega, Morgan"), plain(" · Room 4")]]), {
    names: ["Person", "Employee ID", "Details"],
    rows: [[[value("Sample, Avery")], [value("10101010")], []], [[value("Vega, Morgan")], [], [plain("Room 4")]]],
  });
});

it("leaves a list that does not start with a name as bullets", () => {
  assert.equal(replyTable({ items: [[plain("48 runs finished")], [plain("0 failed, 0 partial")]] }), undefined);
});

it("makes one table for each workflow and links the runs the server described", () => {
  const sessions = new Map([view(RUN, "Sample, Avery", "Person Lookup")]);
  assert.deepEqual(startedTables([session(RUN, "Checking UCPath"), session(OTHER, "Separations dry run")], sessions), [
    { title: "Started Person Lookup", names: ["Person"], rows: [[[{ kind: "link", label: "Sample, Avery", target: target(RUN) }]]] },
    { title: "Started a run", names: ["Run"], rows: [[[bold("Separations dry run")]]] },
  ]);
});
