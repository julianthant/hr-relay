import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { StartStepOmissionRefusedError, projectStartRows, projectStartSteps, resolveStartStepOmissions } from "../../../src/backend/runs/start/step-selection.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";

const descriptor = WORKFLOW_MODULES.find(({ descriptor: candidate }) => String(candidate.id) === "work-study")!.descriptor;

describe("Work-Study Start run rows", () => {
  it("serves two switches in order, with typed PayPath values and a done-by-hand transaction", () => {
    assert.deepEqual(projectStartRows(descriptor).map(({ key, kind, lockReason, target, manual }) =>
      [key, kind, lockReason, target?.step, manual?.form.fields.map(field => field.key), manual?.forces]), [
      ["ucpath-auth", "switch", undefined, "ucpath-auth", ["emplId", "displayedName", "positionNumber", "effectiveDate", "positionChangeReason", "positionPool"], []],
      ["transaction", "switch", undefined, "transaction", [], []],
    ]);
    assert.deepEqual(descriptor.stepLocks, []);
  });

  it("requires a complete PayPath form when the read is turned off", () => {
    const selected = ["reference-check", "transaction"];
    assert.throws(() => resolveStartStepOmissions(descriptor, selected, undefined),
      (error: unknown) => error instanceof StartStepOmissionRefusedError && error.code === "facts-missing");
    assert.throws(() => resolveStartStepOmissions(descriptor, selected, [{ step: "ucpath-auth", facts: {} }]),
      (error: unknown) => error instanceof StartStepOmissionRefusedError && error.code === "facts-invalid");
  });

  it("keeps the reference checks and transaction graph when all steps are selected", () => {
    assert.equal(resolveStartStepOmissions(descriptor, projectStartSteps(descriptor).map(({ key }) => key), undefined), undefined);
    const nodes = descriptorRuntimeNodes(descriptor).map((node) => [String(node.id), node.kind, node.dependsOn.map(String), "dryRun" in node ? node.dryRun ?? null : null]);
    assert.deepEqual(nodes, [
      ["reference-fields-start", "task", [], null],
      ["reference-field-review-start", "gate", ["reference-fields-start"], null],
      ["paypath-position", "task", [], null],
      ["reference-fields-paypath-position", "task", ["paypath-position", "reference-fields-start", "reference-field-review-start"], null],
      ["reference-field-review-paypath-position", "gate", ["reference-fields-paypath-position"], null],
      ["transaction-plan", "task", ["paypath-position"], null],
      ["active-status", "task", ["transaction-plan"], null],
      ["review-work-study-date", "gate", ["active-status"], null],
      ["kronos-clock-in", "task", ["active-status", "review-work-study-date"], null],
      ["save-transaction", "transaction", ["transaction-plan", "active-status", "kronos-clock-in"], "stop-after-prepare"],
    ]);
  });
});
