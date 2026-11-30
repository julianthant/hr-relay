import assert from "node:assert/strict";
import { it } from "vitest";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { separationsWorkflow } from "../../../../src/workflows/separations/workflow.js";
import { workStudyWorkflow } from "../../../../src/workflows/work-study/workflow.js";
import separations from "./run-dialog-separations.json" with { type: "json" };
import workStudy from "./run-dialog-work-study.json" with { type: "json" };

it("the saved Separations dialog uses the current contract fingerprint", () => {
  assert.equal(separations.descriptorFingerprint, compileWorkflow(separationsWorkflow).descriptor.contractFingerprint);
});

it("the saved Work-Study dialog uses the current contract fingerprint", () => {
  assert.equal(workStudy.descriptorFingerprint, compileWorkflow(workStudyWorkflow).descriptor.contractFingerprint);
});
