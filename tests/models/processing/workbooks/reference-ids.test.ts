import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../../src/models/processing/workbooks/reference-fields.js", () => {
  throw new Error("Reference identities must not load CompareReferenceFields");
});

it("maps review gates without loading workbook task contracts", async () => {
  const {
    EMPLOYEE_REFERENCE_CHECK, REFERENCE_CHECK_ID, REFERENCE_FIELDS_PREFIX, REFERENCE_LOOKUP_NODE,
    referenceComparisonForGate, referenceReviewId,
  } = await import("../../../../src/models/processing/workbooks/reference-ids.js");
  assert.equal(referenceReviewId("start"), "reference-field-review-start");
  assert.equal(referenceComparisonForGate("reference-field-review-start"), `${REFERENCE_FIELDS_PREFIX}start`);
  assert.equal(referenceComparisonForGate("hire-review"), undefined);
  assert.equal(REFERENCE_LOOKUP_NODE, "reference-person-lookup");
  assert.deepEqual(EMPLOYEE_REFERENCE_CHECK, { id: REFERENCE_CHECK_ID, keyFieldId: "eid" });
});
