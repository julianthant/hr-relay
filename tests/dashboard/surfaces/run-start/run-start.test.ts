// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, onTestFinished } from "vitest";
import { StartPlanRequestSchema as StartPlanSubmissionSchema, type StartPlanWire as StartPlanResponse } from "../../../../src/models/dashboard/start-plan.js";
import { type CommandResult } from "../../../../src/rules/commands/commands.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const { cleanup, openDialog, stubClient, WORKFLOW_ID, TYPED, WORKFLOWS, APPLIED, CONFLICT, planResponse, planIsDrawn, reachResult, closed, intakeHandoffs, settle, buttons } = createRunStartDialogHarness();

it("reveals the launched workflow after an applied start", async () => {
  onTestFinished(cleanup);
  const revealed: string[] = [];
  const client = stubClient({
    submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001"),
    executeCommand: async () => APPLIED,
  });
  const dialog = await openDialog(client, undefined, (workflowId) => revealed.push(workflowId));
  await dialog.type(TYPED);
  await dialog.press("Next");
  assert.deepEqual(revealed, []);
  await dialog.press("Start run");
  assert.deepEqual(revealed, [WORKFLOW_ID]);
  assert.deepEqual(closed, [false], "a confirmed start must dismiss the modal");
  assert.equal(window.sessionStorage.length, 0, "an applied submission must clear durable recovery");
  assert.ok(!dialog.text().includes("Start applied"));
});

it("keeps the current view after a refused start", async () => {
  onTestFinished(cleanup);
  const revealed: string[] = [];
  const dialog = await openDialog(stubClient({
    submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001"),
    executeCommand: async () => CONFLICT,
  }), undefined, (workflowId) => revealed.push(workflowId));
  await dialog.type(TYPED);
  await dialog.press("Next");
  await dialog.press("Start run");
  assert.deepEqual(revealed, []);
});

it("Enter advances and starts, Shift+Enter keeps its newline, buttons keep their own Enter", async () => {
  onTestFinished(cleanup);
  const revealed: string[] = [];
  const dialog = await openDialog(stubClient({
    submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001"),
    executeCommand: async () => APPLIED,
  }), undefined, (workflowId) => revealed.push(workflowId));
  assert.equal(await dialog.enter(), false, "Enter does nothing while Continue is unavailable");
  await dialog.type(TYPED);
  assert.doesNotMatch(dialog.text(), /Enter to/u, "the footer names no shortcut");
  assert.equal(await dialog.enter({ shift: true }), false, "Shift+Enter keeps its newline");
  assert.equal(dialog.stage(), "Input");
  const close = buttons().find(button => button.getAttribute("aria-label") === "Close");
  assert.ok(close);
  assert.equal(await dialog.enter({ on: close }), false, "a focused button keeps its Enter");
  assert.equal(await dialog.enter(), true);
  assert.equal(dialog.stage(), "Start");
  for (let wait = 0; wait < 6; wait += 1) await settle();
  assert.doesNotMatch(dialog.text(), /Enter to/u);
  assert.deepEqual(revealed, []);
  await dialog.enter({ on: document.body });
  assert.deepEqual(revealed, [WORKFLOW_ID]);
});

describe("a settlement and the request it answers", () => {
  afterEach(cleanup);

  it("does not land a plan for text the operator has already edited away", async () => {

    let release: ((plan: StartPlanResponse) => void) | undefined;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => new Promise<StartPlanResponse>((resolve) => {
        release = resolve;
      }),
      executeCommand: async () => {
        throw new Error("no command may be sent while a plan is in flight");
      },
    }));

    await dialog.type(TYPED);
    await dialog.press("Next");
    await dialog.press("Start run");
    const settlePlan = release;
    assert.ok(settlePlan !== undefined, "the dialog never called submitStartPlan");

    await dialog.press("1 Input");
    await dialog.type("10873698; Sampleworker, Casefixture");

    await act(async () => {
      settlePlan(planResponse("5a000000-0000-4000-8000-000000000001"));
      await Promise.resolve();
    });
    await settle();

    assert.ok(!planIsDrawn(), "a superseded plan landed on the edited form");
    assert.equal(dialog.stage(), "Input");
  });

  it("offers no way back to edit a plan whose command is out, and lands its reply", async () => {

    let release: ((result: CommandResult) => void) | undefined;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001"),
      executeCommand: async () => new Promise<CommandResult>((resolve) => {
        release = resolve;
      }),
    }));

    await dialog.type(TYPED);
    await dialog.press("Next");
    await dialog.press("Start run");
    const settleCommand = release;
    assert.ok(settleCommand !== undefined, "the dialog never called executeCommand");

    assert.equal(dialog.disabled("1 Input"), true);
    await dialog.press("1 Input");
    assert.equal(dialog.stage(), "Start");

    await act(async () => {
      settleCommand(APPLIED);
      await Promise.resolve();
    });
    for (let wait = 0; wait < 4; wait += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

    assert.deepEqual(closed, [false], "the applied reply closed the dialog");
  });
});

describe("a plan with a refused entry", () => {
  afterEach(cleanup);

  it("starts by neither the button nor Enter until it is fixed", async () => {
    const commands: unknown[] = [];
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => ({ ...planResponse("5a000000-0000-4000-8000-000000000001"), priority: "bulk", refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] }),
      executeCommand: async command => { commands.push(command); return APPLIED; },
    }));
    await dialog.type(`${TYPED}\n10873699`);
    await dialog.press("Start run");
    for (let wait = 0; wait < 6; wait += 1) await settle();
    assert.ok(planIsDrawn(), "the plan never rendered");
    assert.equal(dialog.disabled("Start run"), true);
    assert.equal(await dialog.enter({ on: document.body }), false, "Enter does what the button does: nothing");
    for (let wait = 0; wait < 6; wait += 1) await settle();
    assert.deepEqual(commands, []);
    assert.ok(!dialog.text().includes("Enter to start"));
  });
});

describe("a plan outlives nothing that shaped it, in the dialog", () => {
  afterEach(cleanup);

  it.each([false, true])("drops the plan for every choice and switch on the last page (Customize steps %s)", async customize => {
    const workflow = WORKFLOWS.find(entry => entry.workflowId === WORKFLOW_ID);
    assert.ok(workflow?.inputRun.state === "present");
    const dryRuns = { ...workflow, inputRun: { ...workflow.inputRun, surface: { ...workflow.inputRun.surface, supportsDryRun: true } } };
    const offered = () => [...document.querySelectorAll<HTMLInputElement>('.launch-content :is(input[type="radio"], [role="switch"], [role="checkbox"])')]
      .filter(node => !node.matches(":disabled") && !(node.type === "radio" && node.checked));
    const planned = async () => {
      const dialog = await openDialog(stubClient({
        submitStartPlan: async () => ({ ...planResponse("5a000000-0000-4000-8000-000000000001"), planned: [], refused: [{ entry: 1, code: "input-invalid", message: "Bad row." }] }),
      }), { workflows: [dryRuns], panelWorkflowId: WORKFLOW_ID });
      await dialog.type(TYPED);
      await dialog.press("Next");
      if (customize) { await dialog.press("Customize steps"); await dialog.press("Next"); }
      for (let wait = 0; wait < 6; wait += 1) await settle();
      await dialog.press("Start live run");
      for (let wait = 0; wait < 6; wait += 1) await settle();
      assert.ok(planIsDrawn(), "the plan never rendered");
      return offered();
    };
    const count = (await planned()).length;
    assert.ok(count >= (customize ? 1 : 4), `the steps, or Customize steps, Dry run, Priority and Browser mode: ${String(count)}`);
    for (let index = 0; index < count; index += 1) {
      await cleanup();
      const node = (await planned())[index];
      await act(async () => node.click());
      await settle();
      assert.ok(!planIsDrawn(), `the plan survived ${node.getAttribute("aria-label") ?? node.closest("label")?.textContent ?? node.outerHTML}`);
    }
  });

  it("drops the plan when a run control moves under it", async () => {

    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => ({ ...planResponse("5a000000-0000-4000-8000-000000000001"), priority: "bulk", refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] }),
    }));
    await dialog.type(`${TYPED}\n10873699`);
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    await dialog.press("Start run");
    assert.ok(planIsDrawn(), "the plan never rendered");

    await dialog.choosePriority("interactive");

    assert.ok(!planIsDrawn(), "the plan survived a control that re-fingerprints the request");
    assert.equal(dialog.stage(), "Start");
  });


});

describe("keeps optional steps and removes only the per-start destination", () => {
  afterEach(cleanup);

  it("keeps Options and the Steps page while omitting destination controls", async () => {
    let submitted: unknown;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async (input) => {
        submitted = input;
        return planResponse("5a000000-0000-4000-8000-000000000001");
      },
    }));

    await dialog.type(TYPED);
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    assert.ok(dialog.text().includes("Customize steps"));
    assert.ok(!dialog.text().includes("CRM Dates"), "Steps show only once Customize steps is on");
    assert.ok(!dialog.text().includes("Destination"));
    assert.ok(!dialog.text().includes("Test instance"));
    assert.ok(dialog.text().includes("Runs before bulk batches."));
    assert.equal(document.querySelectorAll('input[type="radio"][name^="Browser mode-"]').length, 2);
    assert.doesNotMatch(dialog.text(), /Active policy|Workflow version|Fixed by the selected workflow/u);
    const selectedWorkflow = document.body.querySelector('nav[aria-label="Workflow"] button[aria-current="page"]');
    const workflow = WORKFLOWS.find((candidate) => candidate.workflowId === WORKFLOW_ID);
    assert.ok(workflow !== undefined);
    assert.ok(selectedWorkflow?.textContent?.includes(workflow.label), "the desktop picker must identify the selected workflow");
    assert.equal(
      document.body.querySelectorAll("select:disabled").length,
      0,
      "fixed workflow facts must not draw disabled dropdowns",
    );

    await dialog.press("Customize steps");
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Steps");
    assert.ok(dialog.text().includes("CRM Dates"), "the optional step disappeared");
    await dialog.press("CRM Dates");
    await dialog.press("Start run");
    assert.equal(dialog.stage(), "Steps");
    assert.ok(!dialog.text().includes("Destination"));
    assert.ok(!dialog.text().includes("Test instance"));
    assert.ok(!dialog.text().includes("Test destination"));
    assert.ok(!dialog.text().toLowerCase().includes("test ·"), "the last stage still draws a test-target badge");

    assert.ok(typeof submitted === "object" && submitted !== null, "the dialog never requested a start plan");
    assert.equal(
      Object.hasOwn(submitted, "requestedInstance"),
      false,
      "the dashboard request still carries requestedInstance",
    );
    const request = StartPlanSubmissionSchema.parse(submitted);
    assert.deepEqual(
      request.selectedStepKeys,
      ["searching", "cross-verify", "active-status", "crm-dates"],
      "Customize steps sent stale/default keys instead of the operator's exact selection",
    );
  });
});

describe("browser presentation is an immutable Run Options choice", () => {
  afterEach(cleanup);

  it("offers both modes, defaults to headed with required screenshots, and submits an explicit browser override", async () => {
    let submitted: unknown;
    const dialog = await openDialog(stubClient({ submitStartPlan: async (input) => {
      submitted = input;
      return planResponse("5a000000-0000-4000-8000-000000000001");
    } }));
    await dialog.type(TYPED);
    await dialog.press("Next");
    const modes = [...document.querySelectorAll<HTMLInputElement>('input[type="radio"][name^="Browser mode-"]')];
    assert.deepEqual(modes.map(mode => mode.value), ["headed", "headless"]);
    assert.equal(modes.find(mode => mode.value === "headed")?.checked, true);
    const screenshotControl = buttons().find(button => buttonName(button) === "Capture screenshots");
    assert.equal(screenshotControl === undefined, true, "Required screenshots must not have an off control");
    assert.ok(!dialog.text().includes("Always on"), "the Screenshots row is gone");
    assert.ok(!dialog.text().includes("Screenshots"), "the Screenshots row is gone");
    await dialog.chooseBrowserMode("headless");
    await dialog.press("Start run");
    const request = StartPlanSubmissionSchema.parse(submitted);
    assert.equal(request.browserMode, "headless");
    assert.equal(request.captureBrowserScreenshots, true);
  });
});

describe("the compact confirmation keeps the exact input basis", () => {
  afterEach(cleanup);

  it("summarizes what was typed after the result settles", async () => {
    const dialog = await reachResult();
    assert.equal(closed.at(-1), false);
    assert.equal(dialog.typedInput().value, TYPED);
  });

});

describe("a terminal refusal closes and invalidates the plan", () => {
  afterEach(cleanup);
  it("closes with the typed draft intact and no terminal panel", async () => {
    const dialog = await reachResult();
    assert.equal(closed.at(-1), false);
    assert.equal(dialog.stage(), "Input");
    assert.equal(planIsDrawn(), false);
    assert.equal(dialog.typedInput().value, TYPED);
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(dialog.text().includes("The start plan moved under this form"), false);
  });
});

describe("spreadsheet registration stays outside Run", () => {
  afterEach(cleanup);

  it("keeps typed Input as the start method without import tabs", async () => {
    const dialog = await openDialog(stubClient({}));
    assert.equal(document.querySelectorAll('[role="tab"]').length, 0);
    assert.equal(dialog.stage(), "Input");
    assert.equal(dialog.typedInput().value, "");
  });
  it("keeps the full run path and offers no upload that could enqueue spreadsheet rows", async () => {
    await openDialog(stubClient({}));
    assert.equal(document.querySelectorAll('[aria-label="Run configuration path"] li').length, 2);
    assert.equal(document.querySelectorAll('input[type="file"]').length, 0);
    assert.deepEqual(intakeHandoffs, []);
  });
  it("a served intake capability does not restore the retired upload action", async () => {
    const dialog = await openDialog(stubClient({}));
    await dialog.type(TYPED); await dialog.press("Next");
    assert.ok(!dialog.text().includes("Import a spreadsheet"));
    assert.deepEqual(intakeHandoffs, []);
  });
  it("omits reference controls for a workflow without declared references", async () => {
    let submission: unknown;
    const dialog = await openDialog(stubClient({ submitStartPlan: async input => { submission = input; return planResponse("5a000000-0000-4000-8000-000000000001"); } }));
    await dialog.type(TYPED); await dialog.press("Next");
    assert.equal(dialog.text().includes("Workbook · Optional"), false);
    assert.equal(dialog.text().includes("Reference spreadsheet"), false);
    await dialog.press("Start run");
    const request = StartPlanSubmissionSchema.parse(submission);
    assert.equal(request.submissions.length, 1); assert.equal(Object.hasOwn(request, "workbookId"), false);
  });
  it("keeps mock registration from becoming a prerequisite for a live start", async () => {
    const dialog = await openDialog(stubClient({ submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001") }));
    await dialog.type(TYPED); await dialog.press("Next");
    assert.equal(dialog.stage(), "Start"); assert.equal(dialog.disabled("Start run"), false);
    assert.equal([...document.querySelectorAll("dt")].some(label => label.textContent === "Workbook"), false);
    assert.ok(!dialog.text().includes("Import spreadsheet"));
  });
  it("returning from Start preserves typed input and the complete path", async () => {
    const dialog = await openDialog(stubClient({}));
    await dialog.type(TYPED); await dialog.press("Next"); await dialog.press("1 Input");
    assert.equal(dialog.stage(), "Input"); assert.equal(dialog.typedInput().value, TYPED);
    assert.equal(document.querySelectorAll('[aria-label="Run configuration path"] li').length, 2);
    assert.equal(document.querySelectorAll('input[type="file"]').length, 0);
  });
});
