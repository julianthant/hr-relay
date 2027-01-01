import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { DecisionEvidenceSchema } from "../../../src/models/trust/evidence.js";
import { GateDecisionOutcomeSchema, GateDecisionArmSchema, GATE_DECISIONS, GateDecisionDeclarationSchema, gateDecisionFor } from "../../../src/models/trust/gate-decisions.js";

describe("gate resolution declarations", () => {
  it("shares the exact gate outcomes with decision receipts and refuses unknown outcomes", () => {
    assert.ok(DecisionEvidenceSchema.shape.outcome === GateDecisionOutcomeSchema);
    assert.deepEqual(GateDecisionOutcomeSchema.options, ["taken", "not-taken", "blocked", "approved", "rejected"]);
    assert.equal(DecisionEvidenceSchema.shape.outcome.safeParse("unknown").success, false);
  });

  it("declares the private workbook source and exact pending input binding for every roster proof", () => {
    for (const declaration of GATE_DECISIONS.filter(value => value.gateId === "roster-choice")) {
      assert.deepEqual(declaration.resolution, { source: "workbook-reference", boundInputPath: "roster.binding.referenceDigest",
        inputCondition: { path: "roster.state", equals: "resolve-required" } });
      assert.equal(declaration.boundEvidencePath, "row.binding.referenceDigest");
      const { boundEvidencePath: _bound, ...missing } = declaration;
      assert.equal(GateDecisionDeclarationSchema.safeParse(missing).success, false);
    }
    assert.deepEqual(gateDecisionFor("separations", "identity-approval").resolution, { source: "operator" });
  });
  it("refuses absent or undeclared resolution policies", () => {
    const { resolution: _policy, ...declaration } = gateDecisionFor("onboarding", "roster-choice");
    assert.equal(GateDecisionDeclarationSchema.safeParse(declaration).success, false);
    assert.equal(GateDecisionDeclarationSchema.safeParse({ ...declaration, resolution: { source: "unverified" } }).success, false);
  });
  it("requires a matching batch selection and captured source binding for every registered row gate", () => {
    const batches = GATE_DECISIONS.filter(value => value.gateId === "worksheet-row-choice" || value.gateId === "document-row-choice");
    assert.ok(batches.length > 0);
    for (const declaration of batches) {
      const { rowSelection: _selection, ...missing } = declaration;
      assert.equal(GateDecisionDeclarationSchema.safeParse(missing).success, false);
      assert.equal(GateDecisionDeclarationSchema.safeParse({ ...declaration, resolution: { source: "operator" } }).success, false);
      assert.equal(GateDecisionDeclarationSchema.safeParse({ ...declaration, rowSelection: declaration.rowSelection === "crm-documents" ? "i9-retention" : "crm-documents" }).success, false);
    }
  });
  it("limits a first row-choice version to the I-9 registrations and refuses one without a row selection", () => {
    assert.deepEqual(GATE_DECISIONS.filter(value => value.rowSelectionFromVersion !== undefined).map(value => [value.workflowId, value.rowSelectionFromVersion]),
      [["i9-check-start", 2], ["i9-check-start-roster-reference", 2], ["i9-check-start-retention", 2]]);
    const unselected = { ...gateDecisionFor("separations", "identity-approval"), rowSelectionFromVersion: 2 };
    assert.equal(GateDecisionDeclarationSchema.safeParse(unselected).success, false);
  });
  it("binds every CRM row-choice gate to its retained resolution checkpoint", () => {
    for (const workflow of ["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"]) {
      assert.deepEqual(gateDecisionFor(workflow, "document-row-choice").resolution,
        { source: "workbook-reference", boundNodeId: "document-rows", boundOutputPath: "referenceDigest" });
    }
  });
});

it("requires option labels and permits concise hints", () => {
  const arm = gateDecisionFor("separations", "identity-approval").arms[0];
  const { hint: _hint, ...plain } = arm;
  assert.deepEqual(GateDecisionArmSchema.parse(plain), plain);
  assert.equal(GateDecisionArmSchema.parse({ ...plain, hint: "Check identity" }).hint, "Check identity");
  assert.throws(() => GateDecisionArmSchema.parse({ ...plain, hint: "" }));
  assert.throws(() => GateDecisionArmSchema.parse({ ...plain, label: "" }));
});
