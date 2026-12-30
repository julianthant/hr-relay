// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { launchModes } from "../../../../src/backend/runs/start/launch-modes.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { CompensationInput } from "../../../../src/models/workflows/comp-update/input.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);
it("captures one Compensation Update employee ID and leaves the protected rate and date derived by the workflow", async () => {
  const descriptor = DESCRIPTORS.find(flow => flow.id === "comp-update");
  assert.ok(descriptor?.surfaces.inputRun);
  const workflow = { ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
    launchModes: launchModes(descriptor), steps: projectStartSteps(descriptor), inputRun: { state: "present" as const, surface: descriptor.surfaces.inputRun } };
  let request: unknown;
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: async input => {
    request = input;
    return h.planResponse("5a000000-0000-4000-8000-000000000001");
  } }), { workflows: [workflow], panelWorkflowId: descriptor.id });
  assert.equal(dialog.disabled("Next"), true);
  await dialog.type("10000001");
  assert.equal(dialog.disabled("Next"), false);
  await dialog.press("Next");
  assert.doesNotMatch(dialog.text(), /Start live run/u);
  await dialog.press("Start dry run");
  assert.equal(StartPlanRequestSchema.parse(request).dryRun, true);
  const submissions = StartPlanRequestSchema.parse(request).submissions;
  assert.deepEqual(submissions, [{ emplId: "10000001" }]);
  for (const input of submissions) assert.deepEqual(CompensationInput.parse(input), input);
  assert.equal(CompensationInput.safeParse({ emplId: "10000001", newRate: 20 }).success, false);
});
