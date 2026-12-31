// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { START_DOOR_ABSENCE } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-day.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { RUN_DIALOG_REFERENCE_READS, runDialogReferenceReads } from "../../../support/fixtures/dashboard/run-dialog-reference-fixtures.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const SERVED = parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows).map((entry): RunStartWorkflow => {
  const start = entry.start;
  return { workflowId: String(entry.id), label: entry.label, categoryId: entry.categoryId, role: entry.role, icon: entry.icon,
    enqueue: start.enqueue, version: start.version, steps: start.steps,
    inputRun: start.inputRun === undefined ? { state: "absent", reason: START_DOOR_ABSENCE["no-typed-input"] } : { state: "present", surface: start.inputRun },
    requiredWorkbookFields: start.requiredWorkbookFields, workbookReference: start.workbookReference };
});
const STARTABLE = SERVED.filter(flow => flow.inputRun.state === "present" && flow.inputRun.surface.assistantOnly !== true);

function footerClient() {
  const flow = SERVED.find(item => item.workflowId === "process-eid");
  assert.ok(flow?.workbookReference);
  const reference = flow.workbookReference;
  return h.stubClient(runDialogReferenceReads(["Roster"], reference.id, {
    workflowId: flow.workflowId, label: flow.label, keyFieldId: reference.keyFieldId, fields: flow.requiredWorkbookFields,
    reference, row: ["Jordan Sampleworker", "T009000001", "10000001"],
  }));
}

describe("Run dialog footer and priority wording", () => {
  it("names every operator-startable workflow in the footer", async () => {
    assert.deepEqual(STARTABLE.map(flow => flow.label).sort(), [
      "CRM Document Download", "Oath Signature", "OnBase Document Lookup", "Onboarding", "Person Lookup", "Process EID",
      "Search Smart HR Transactions", "Separations", "Work-Study",
    ]);
    for (const workflow of STARTABLE) {
      const dialog = await h.openDialog(footerClient(), { workflows: SERVED, panelWorkflowId: workflow.workflowId });
      if (workflow.workflowId === "process-eid") await h.chooseReference("Roster");
      assert.match(dialog.text(), new RegExp(`${workflow.label} · \\d+ of \\d+ steps`), workflow.workflowId);
      await h.cleanup();
    }
  });
  it("names the picked workflow after switching in the picker", async () => {
    assert.ok(SERVED.some(flow => flow.workflowId === "ucpath-check"));
    const dialog = await h.openDialog(footerClient(), { workflows: SERVED, panelWorkflowId: STARTABLE[0].workflowId });
    assert.doesNotMatch(dialog.text(), /Check in UCPath/u);
    for (const workflow of [...STARTABLE, ...STARTABLE].reverse()) {
      const button = [...document.body.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflow"] button')].find(node => node.textContent?.includes(workflow.label));
      assert.ok(button, workflow.label);
      await act(async () => button.click());
      if (workflow.workflowId === "process-eid") await h.chooseReference("Roster");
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
  it("starts the form directly under the stage tabs", async () => {
    await h.openDialog(h.stubClient({}));
    const next = document.querySelector('[aria-label="Run configuration path"]')?.nextElementSibling;
    assert.equal(next?.getAttribute("data-slot"), "dialog-body");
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

describe("Run dialog footer when a failure and an informative message hold together", () => {
  const PLAN_ID = "5a000000-0000-4000-8000-000000000001";
  const EXPIRED = CommandResultSchema.parse({
    state: "rejected", commandId: "3a000000-0000-4000-8000-000000000003", code: "RUN_START_PLAN_EXPIRED", message: "The plan expired.",
  });
  const FAILING = h.readiness([{ check: "browser.assets", status: "fail", summary: "Relay is missing files." }]);
  const footer = () => document.querySelector("footer")?.textContent ?? "";

  it("shows a failed check ahead of the rebuilt plan, then the rebuilt plan once the check passes", async () => {
    let readiness = h.READY;
    const dialog = await h.openDialog(h.stubClient({
      readPreflight: async () => readiness,
      submitStartPlan: async () => h.planResponse(PLAN_ID),
      executeCommand: async () => EXPIRED,
    }));
    const returnWith = async (next: typeof readiness) => {
      await dialog.rerender({ hidden: true });
      readiness = next;
      await dialog.rerender({});
    };
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    await dialog.press("Customize steps");
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Steps");
    await dialog.press("Start run");
    await vi.waitFor(async () => {
      await h.settle();
      assert.match(footer(), /The plan expired and was rebuilt\. Review it again\./u);
    });
    await returnWith(FAILING);
    assert.equal(dialog.stage(), "Steps");
    assert.equal(dialog.disabled("Start run"), true);
    assert.match(footer(), /1 check failed/u);
    assert.doesNotMatch(footer(), /The plan expired/u);
    await returnWith(h.READY);
    assert.equal(dialog.disabled("Start run"), false);
    assert.match(footer(), /The plan expired and was rebuilt\. Review it again\./u);
  });

  it("shows a failed check ahead of Draft kept", async () => {
    const dialog = await h.openDialog(h.stubClient({ readPreflight: async () => FAILING }));
    await dialog.type(h.TYPED);
    await dialog.press("Close");
    await dialog.rerender({ open: false });
    await dialog.rerender({ open: true });
    assert.match(footer(), /Draft kept/u);
    await dialog.press("Next");
    await h.settle();
    assert.equal(dialog.stage(), "Start");
    assert.equal(dialog.disabled("Start run"), true);
    assert.match(footer(), /1 check failed/u);
    assert.doesNotMatch(footer(), /Draft kept/u);
  });

  it("shows what blocks Next in place of Draft kept", async () => {
    const lookup = h.WORKFLOWS.find(flow => flow.workflowId === h.WORKFLOW_ID);
    assert.ok(lookup);
    const workflow: RunStartWorkflow = { ...lookup, requiredWorkbookFields: ["eid"],
      workbookReference: { id: "roster-type", keyFieldId: "eid", mode: "keys", writableFields: [] } };
    const dialog = await h.openDialog(h.stubClient(RUN_DIALOG_REFERENCE_READS), { workflows: [workflow], panelWorkflowId: workflow.workflowId });
    await dialog.type(h.TYPED);
    await dialog.press("Close");
    await dialog.rerender({ open: false });
    await dialog.rerender({ open: true });
    assert.equal(dialog.typedInput().value, h.TYPED);
    assert.equal(dialog.disabled("Next"), true);
    assert.match(footer(), /Add a reference spreadsheet first\./u);
    assert.doesNotMatch(dialog.text(), /Draft kept/u);
  });
});
