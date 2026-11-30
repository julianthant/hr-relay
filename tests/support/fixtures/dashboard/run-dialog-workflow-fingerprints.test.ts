import assert from "node:assert/strict";
import { it } from "vitest";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { separationsWorkflow } from "../../../../src/workflows/separations/workflow.js";
import { workStudyWorkflow } from "../../../../src/workflows/work-study/workflow.js";
import separations from "./run-dialog-separations.json" with { type: "json" };
import workStudy from "./run-dialog-work-study.json" with { type: "json" };

it.each([
  { snapshot: separations, definition: separationsWorkflow },
  { snapshot: workStudy, definition: workStudyWorkflow },
])("the saved $snapshot.label dialog uses the current contract fingerprint", ({ snapshot, definition }) => {
  assert.equal(snapshot.descriptorFingerprint, compileWorkflow(definition).descriptor.contractFingerprint);
});
