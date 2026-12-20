import assert from "node:assert/strict";
import { it } from "vitest";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import snapshot from "./run-dialog-bootstrap.json" with { type: "json" };
import workStudy from "./run-dialog-work-study.json" with { type: "json" };
import separations from "./run-dialog-separations.json" with { type: "json" };
import onboarding from "./run-dialog-onboarding.json" with { type: "json" };
import { FIXTURE_BOOTSTRAP } from "./fixture-bootstrap.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE, FIXTURE_CHATGPT_OCR_SIGNED_OUT } from "./fixture-chatgpt-account.js";
import { never, RUN_DIALOG_CRM, RUN_DIALOG_READY, RUN_DIALOG_SEVERAL_SHEETS_CATALOG, runDialogClient } from "./run-dialog-story-fixtures.js";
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

it("the intake sessions saved for the Run dialog stories are the served fixture sessions", async () => {
  const { FIXTURE_INTAKE_IDS, FIXTURE_INTAKE_SESSIONS } = await import("./fixture-intake.js");
  const saved = await import("./run-dialog-intake-sessions.json", { with: { type: "json" } });
  assert.deepEqual(saved.default, JSON.parse(JSON.stringify({ ids: FIXTURE_INTAKE_IDS, sessions: FIXTURE_INTAKE_SESSIONS })));
});

it("the story client serves scripted methods and defaults but refuses an unscripted method", async () => {
  const defaults = runDialogClient();
  assert.deepEqual(await defaults.readPreflight(), RUN_DIALOG_READY);
  assert.deepEqual(await defaults.checkChatGptAccount(), FIXTURE_CHATGPT_OCR_AVAILABLE);
  const scripted = runDialogClient({ checkChatGptAccount: async () => FIXTURE_CHATGPT_OCR_SIGNED_OUT });
  assert.deepEqual(await scripted.checkChatGptAccount(), FIXTURE_CHATGPT_OCR_SIGNED_OUT);
  assert.deepEqual(await scripted.readPreflight(), RUN_DIALOG_READY);
  assert.throws(() => scripted.intakeSession("fixture-session"), /client\.intakeSession, which it does not serve/u);
});

it("the pending story answer remains unsettled through the next event loop turn", async () => {
  const pending = Symbol("pending");
  const observed = await Promise.race([never(), new Promise(resolve => setImmediate(() => resolve(pending)))]);
  assert.equal(observed, pending);
});

it("the CRM worksheet story uses the descriptor's read-only roster reference", async () => {
  const workflow = RUN_DIALOG_SEVERAL_SHEETS_CATALOG.find(entry => entry.id === RUN_DIALOG_CRM)?.served;
  assert.ok(workflow);
  const descriptor = WorkflowBootstrapPrimitiveSchema.parse(JSON.parse(await serializeRunDialogWorkflow(RUN_DIALOG_CRM)));
  assert.equal(workflow.workflowId, descriptor.id);
  assert.equal(workflow.label, descriptor.label);
  assert.deepEqual(workflow.requiredWorkbookFields, descriptor.start.requiredWorkbookFields);
  assert.deepEqual(workflow.workbookReference, descriptor.start.workbookReference);
  assert.deepEqual(workflow.workbookReference?.writableFields, []);
});
