// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { buildWorkflowCatalog, servedLaunchWorkflows } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const REGISTERED = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
const SERVED = servedLaunchWorkflows(buildWorkflowCatalog(REGISTERED));
const STARTABLE = SERVED.filter(flow => flow.inputRun.state === "present");
const emptyLibrary = {
  workbookCatalog: async () => [], workbookTypes: async () => [],
  workbookCompatibility: async () => projectWorkbookCompatibility(DESCRIPTORS, []),
};

describe("Run dialog footer and priority wording", () => {
  it("names every operator-startable workflow in the footer", async () => {
    assert.deepEqual(REGISTERED.filter(flow => flow.inputRun.state === "present" && !SERVED.includes(flow)).map(flow => flow.workflowId).sort(),
      ["crm-doc-download", "kronos-pay-rule", "process-eid", "salary-cost-transfer", "ucpath-check"]);
    assert.deepEqual(STARTABLE.map(flow => flow.label).sort(), [
      "Compensation Update", "Oath Signature", "OnBase Document Lookup", "Onboarding", "Person Lookup",
      "Search Smart HR Transactions", "Separations", "Work-Study",
    ]);
    for (const workflow of STARTABLE) {
      await h.openDialog(h.stubClient(emptyLibrary), { workflows: SERVED, panelWorkflowId: workflow.workflowId });
      assert.match(document.querySelector("footer")?.textContent ?? "", new RegExp(`${workflow.label} · \\d+ of \\d+ steps`), workflow.workflowId);
      await h.cleanup();
    }
  });
  it("names the picked workflow after switching in the picker", async () => {
    assert.ok(REGISTERED.some(flow => flow.workflowId === "ucpath-check"));
    const dialog = await h.openDialog(h.stubClient(emptyLibrary), { workflows: SERVED, panelWorkflowId: STARTABLE[0].workflowId });
    assert.doesNotMatch(dialog.text(), /Check in UCPath|Process EID|Salary Cost Transfer|Kronos Pay Rules|CRM Document Download/u);
    for (const workflow of [...STARTABLE, ...STARTABLE].reverse()) {
      const button = [...document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflow"] button')].find(node => h.buttonName(node) === workflow.label);
      assert.ok(button, workflow.label);
      await act(async () => button.click());
      assert.match(document.querySelector("footer")?.textContent ?? "", new RegExp(`${workflow.label} · \\d+ of \\d+ steps`), workflow.workflowId);
    }
  });
  it("words priority as Priority, never Interactive or Bulk", async () => {
    const dialog = await h.openDialog(h.stubClient({ submitStartPlan: async () => h.planResponse("5a000000-0000-4000-8000-000000000001") }));
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    assert.match(dialog.text(), /Priority/u);
    assert.doesNotMatch(dialog.text(), /Interactive|Bulk/u);
  });
  it("opens a long notice outside its single alert", async () => {
    const message = "Cannot start because the selected worksheet has changed since you chose it, choose the worksheet again to continue";
    const refusal = { entry: 1, code: "capability-unavailable" as const, message };
    const dialog = await h.openDialog(h.stubClient({ submitStartPlan: async () => ({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), planned: [], refused: [refusal] }) }));
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    await dialog.press("Start run");
    const trigger = document.querySelector("footer [role=alert] button");
    assert.ok(trigger instanceof HTMLButtonElement);
    assert.equal(trigger.textContent, message);
    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.equal(trigger.hasAttribute("aria-describedby"), false);
    assert.equal(document.querySelectorAll('[role="alert"]').length, 1);
    assert.equal(document.querySelector('[aria-label="Full notice"] [aria-hidden="true"]')?.textContent, message);
  });
  it.each([
    ["input-invalid", "Invalid input", "Cannot use "],
    ["active-run-exists", "already in this plan", " is listed twice"],
  ] as const)("clips only the name for %s without a Queue action", async (code, message, reason) => {
    const name = "Alex".repeat(32);
    const refusal = { entry: 1, code, message };
    const dialog = await h.openDialog(h.stubClient({ submitStartPlan: async () => ({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), planned: [], refused: [refusal] }) }));
    await dialog.type(name);
    await dialog.press("Next");
    await dialog.press("Start run");
    const row = document.querySelector('[role="alert"][data-notice]');
    assert.equal(row?.querySelector('[tabindex="0"].truncate')?.textContent, name);
    assert.equal(row?.querySelector('[role="group"][tabindex="0"]')?.getAttribute("aria-label"), name);
    assert.equal(row?.textContent, code === "input-invalid" ? reason + name : name + reason);
    assert.ok(row?.querySelector("button") === null);
    assert.equal(dialog.disabled("Start run"), true);
  });
  it("gives a plan refused for a run in progress one row with its own way to the queue", async () => {
    const refusal = { entry: 1, code: "active-run-exists" as const, message: "Synthetic active run" };
    const dialog = await h.openDialog(h.stubClient({ submitStartPlan: async () => ({ ...h.planResponse("5a000000-0000-4000-8000-000000000001"), planned: [], refused: [refusal] }) }));
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    await dialog.press("Start run");
    const rows = [...document.querySelectorAll('[role="alert"][data-notice]')];
    assert.equal(rows.length, 1);
    assert.ok(rows[0]?.closest("footer"));
    assert.doesNotMatch(document.querySelector("footer")?.textContent ?? "", / of \d+ steps/u);
    assert.match(rows[0]?.textContent ?? "", /already has a run in progressGo to queue$/u);
    assert.equal(dialog.disabled("Start run"), true);
    await dialog.press("Go to queue");
    assert.equal(h.closed.at(-1), false);
  });
});
