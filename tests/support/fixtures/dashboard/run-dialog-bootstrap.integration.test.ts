import assert from "node:assert/strict";
import { it } from "vitest";
import snapshot from "./run-dialog-bootstrap.json" with { type: "json" };
import workStudy from "./run-dialog-work-study.json" with { type: "json" };
import separations from "./run-dialog-separations.json" with { type: "json" };
import processEid from "./run-dialog-process-eid.json" with { type: "json" };
import onboarding from "./run-dialog-onboarding.json" with { type: "json" };
import { FIXTURE_BOOTSTRAP } from "./fixture-bootstrap.js";
import { REGENERATE_RUN_DIALOG_WORKFLOWS, serializeRunDialogWorkflow } from "./run-dialog-workflow-fixtures.js";

it("the Run dialog's saved bootstrap is the served fixture bootstrap", () => {
  assert.deepEqual(snapshot, JSON.parse(JSON.stringify(FIXTURE_BOOTSTRAP)));
});

it("the Work-Study entry saved for the cancelled-rerun stories is the served one", async () => {
  assert.deepEqual(workStudy, JSON.parse(await serializeRunDialogWorkflow("work-study")), `Regenerate with ${REGENERATE_RUN_DIALOG_WORKFLOWS}`);
});

it("the Separations entry saved for the Steps stories is the served one", async () => {
  assert.deepEqual(separations, JSON.parse(await serializeRunDialogWorkflow("separations")), `Regenerate with ${REGENERATE_RUN_DIALOG_WORKFLOWS}`);
});

it("the Onboarding steps and rows saved for the worksheet stories are the served ones", async () => {
  assert.deepEqual(onboarding, JSON.parse(await serializeRunDialogWorkflow("onboarding")), `Regenerate with ${REGENERATE_RUN_DIALOG_WORKFLOWS}`);
});

it("uses the registered worksheet input in the Process EID dialog", async () => {
  assert.deepEqual(processEid, JSON.parse(await serializeRunDialogWorkflow("process-eid")), `Regenerate with ${REGENERATE_RUN_DIALOG_WORKFLOWS}`);
});
