import assert from "node:assert/strict";
import { it, vi } from "vitest";

vi.mock("../../../src/models/trust/gate-decisions.js", () => {
  throw new Error("Dashboard receipts must not load declared workflow arms");
});
vi.mock("../../../src/models/trust/gate-decision-entries.js", () => {
  throw new Error("Dashboard receipts must not load declared workflow arms");
});
vi.mock("../../../src/models/processing/workbooks/reference-fields.js", () => {
  throw new Error("Dashboard receipts must not load CompareReferenceFields");
});

it("validates decision evidence without loading gate rows or workbook contracts", async () => {
  const { DecisionEvidenceSchema } = await import("../../../src/models/trust/evidence.js");
  const id = "11111111-1111-4111-8111-111111111111";
  const decision = {
    id, kind: "gate", outcome: "approved", reason: "an operator accepted the displayed differences",
    evidence: [`observation:${id}`],
  };
  assert.equal(DecisionEvidenceSchema.parse(decision).outcome, "approved");
  assert.equal(DecisionEvidenceSchema.safeParse({ ...decision, outcome: "continue" }).success, false);
  assert.equal(DecisionEvidenceSchema.safeParse({}).success, false);
});
