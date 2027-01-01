import assert from "node:assert/strict";
import { it } from "vitest";
import { halfWidthFields, type ReviewField } from "../../../../../src/dashboard/surfaces/run-detail/review/review-record-model.js";

const field = (label: string, kind?: ReviewField["kind"]): ReviewField => ({ key: label, label, value: "", ...(kind === undefined ? {} : { kind }) });

it.each([
  { form: "employee", labels: ["Employee ID", "Full Name", "Date Completed", "Street Address", "City", "State", "Postal Code", "Cell Phone", "Home Phone"],
    paired: ["Employee ID", "Full Name", "City", "State", "Cell Phone", "Home Phone"] },
  { form: "contact", labels: ["Full Name", "Relationship", "Cell Phone", "Home Phone", "Work Phone", "Street Address"],
    paired: ["Full Name", "Relationship", "Cell Phone", "Home Phone"] },
  { form: "single field", labels: ["City"], paired: [] },
])("gives only paired $form fields half a row", ({ labels, paired }) => {
  assert.deepEqual([...halfWidthFields(labels.map(label => field(label)))], paired);
});

it("never pairs a field with a check box", () => {
  assert.deepEqual([...halfWidthFields([field("City"), field("Employee signed", "boolean"), field("State")])], []);
});
