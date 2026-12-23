// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, it } from "vitest";
import { START_DOOR_ABSENCE } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import { RunStartNotice } from "../../../../src/dashboard/surfaces/run-start/run-start-sections.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const SERVED = parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows).map((entry): RunStartWorkflow => {
  const start = entry.start;
  return { workflowId: String(entry.id), label: entry.label, categoryId: entry.categoryId, role: entry.role, icon: entry.icon,
    enqueue: start.enqueue, version: start.version, steps: start.steps,
    inputRun: start.inputRun === undefined ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] } : { state: "present", surface: start.inputRun },
    spreadsheetIntake: start.spreadsheetIntake, requiredWorkbookFields: start.requiredWorkbookFields, workbookReference: start.workbookReference };
});
const STARTABLE = SERVED.filter(flow => flow.inputRun.state === "present" && flow.inputRun.surface.assistantOnly !== true);

describe("Run dialog footer and priority wording", () => {
  it("names every operator-startable workflow in the footer", async () => {
    assert.deepEqual(STARTABLE.map(flow => flow.label).sort(), [
      "CRM Document Download", "Oath Signature", "OnBase Document Lookup", "Onboarding", "Person Lookup",
      "Search Smart HR Transactions", "Separations", "Work-Study",
    ]);
    for (const workflow of STARTABLE) {
      const dialog = await h.openDialog(h.stubClient({}), { workflows: SERVED, panelWorkflowId: workflow.workflowId });
      assert.match(dialog.text(), new RegExp(`${workflow.label} · \\d+ of \\d+ steps`), workflow.workflowId);
      await h.cleanup();
    }
  });
  it("names the picked workflow after switching in the picker", async () => {
    assert.ok(SERVED.some(flow => flow.workflowId === "ucpath-check"));
    const dialog = await h.openDialog(h.stubClient({}), { workflows: SERVED, panelWorkflowId: STARTABLE[0].workflowId });
    assert.doesNotMatch(dialog.text(), /Check in UCPath/u);
    for (const workflow of [...STARTABLE, ...STARTABLE].reverse()) {
      const button = [...document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflow"] button')].find(node => node.textContent?.includes(workflow.label));
      assert.ok(button, workflow.label);
      await act(async () => button.click());
      assert.match(dialog.text(), new RegExp(`${workflow.label} · \\d+ of \\d+ steps`), workflow.workflowId);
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
  it("gives a refused plan its own row and action beside another failure", () => {
    const view = { recoveryError: null, error: "Could not start the run", planRefusal: { sentence: "Already in the queue", goesToQueue: true } } as ComponentProps<typeof RunStartNotice>["view"];
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(RunStartNotice, { view, notice: null, onGoToQueue() {} }));
    const rows = [...host.querySelectorAll('[role="alert"]')].map(row => [row.querySelector("span")?.textContent, row.querySelector("button")?.textContent]);
    assert.deepEqual(rows, [["Could not start the run", undefined], ["Already in the queue", "Go to queue"]]);
  });
});
