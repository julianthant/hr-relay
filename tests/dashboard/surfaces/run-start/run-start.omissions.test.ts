// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it, onTestFinished, vi } from "vitest";
import { StartPlanRequestSchema as StartPlanSubmissionSchema, type StartPlanWire as StartPlanResponse, StartPlanWireSchema as StartPlanResponseSchema } from "../../../../src/models/dashboard/start-plan.js";
import { type CommandResult } from "../../../../src/rules/commands/commands.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { CASCADING_SEPARATIONS, SEPARATIONS, SEPARATIONS_OMITTABLE_WRITES, SEPARATIONS_WORKFLOWS } from "../../../support/fixtures/dashboard/run-start.omissions-fixtures.js";

type OpenDialog = Awaited<ReturnType<typeof openDialog>>;
const { cleanup, openDialog, stubClient, ACTOR_ID, HASH, APPLIED, closed } = createRunStartDialogHarness();

const DOCUMENT = "4502";

function separationsPlan(omittedSteps?: readonly string[]): StartPlanResponse {
  return StartPlanResponseSchema.parse({
    wireVersion: 1,
    startPlanId: "5a000000-0000-4000-8000-000000000009",
    workflowId: "separations",
    expectedVersion: 4,
    expiresAt: "2026-08-26T21:47:03.000Z",
    dryRun: false,
    priority: "interactive",
    plannedBy: ACTOR_ID,
    configSnapshotId: "c0000000-0000-4000-8000-000000000001",
    ...(omittedSteps === undefined || omittedSteps.length === 0 ? {} : { omittedSteps: [...omittedSteps] }),
    fingerprints: {
      descriptorFingerprint: HASH,
      configFingerprint: HASH,
      ingressSchemaHash: HASH,
      canonicalInputSchemaHash: HASH,
      inputFingerprint: HASH,
    },
    planned: [{
      logicalKey: "entry:9",
      title: "Fixture plan row",
      subtitle: DOCUMENT,
      matchKey: `kuali-document:${DOCUMENT}`,
    }],
    refused: [],
  });
}

it("shows the Dry run switch without a helper sentence", async () => {
  onTestFinished(cleanup);
  const base = SEPARATIONS_WORKFLOWS.find(workflow => workflow.workflowId === "separations");
  assert.ok(base?.inputRun.state === "present");
  const typed = {
    ...base,
    launchModes: { state: "live" as const, supportsDryRun: true },
    inputRun: { state: "present" as const, surface: { ...base.inputRun.surface, supportsDryRun: false } },
  };
  const dialog = await openDialog(stubClient({}), {
    workflows: SEPARATIONS_WORKFLOWS.map(workflow => workflow.workflowId === typed.workflowId ? typed : workflow),
    panelWorkflowId: "separations",
  });
  await dialog.type(DOCUMENT);
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Start");
  const row = [...document.querySelectorAll(".ds-run-row")].find(node => node.textContent?.includes("Dry run"));
  assert.ok(row, "the typed dry-run row is missing");
  assert.equal(row.textContent, "Dry runNo submissionDry run");
  assert.equal((row.textContent ?? "").includes("or saving"), false);
});

async function openSteps(client: DashboardClient, typed: string = DOCUMENT, scenario: typeof SEPARATIONS = SEPARATIONS): Promise<OpenDialog> {
  const dialog = await openDialog(client, scenario);
  await dialog.type(typed);
  await dialog.press("Next");
  await dialog.press("Customize steps");
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  return dialog;
}

describe("an omittable step draws its own form when it is left out", () => {
  afterEach(cleanup);

  it("draws nothing while the step is included, and the step's declared fields once it is not", async () => {

    const dialog = await openSteps(stubClient({}));
    assert.ok(!dialog.text().includes("Last day worked"), "an included step already asked for facts");

    await dialog.press("Kronos timecard");
    assert.ok(dialog.text().includes("Last day worked"), "omitting the step drew no form");
    assert.ok(dialog.text().includes("Separation date"));

    assert.ok(dialog.text().includes("Enter last day worked for kronos timecard."), "the first missing field drew no error in place of its help");
    assert.ok(dialog.text().includes("The last day on pay status, MM/DD/YYYY"), "a field without an error drew no help line");
    assert.ok(dialog.text().includes("7 of 8 included"));
  });

  it("draws nothing under an omitted step that asks for nothing at all", async () => {
    const dialog = await openSteps(stubClient({}), DOCUMENT, SEPARATIONS_OMITTABLE_WRITES);
    await dialog.press("Kuali finalization");
    const row = [...document.body.querySelectorAll(".ds-run-row")].find(candidate => candidate.textContent?.includes("Kuali finalization"));
    assert.ok(row !== undefined, "the step's row is drawn");
    assert.equal(row.children.length, 1, "a form with no fields drew something under its row");
  });

  it("draws an enum as a choice with NO pre-selected value", async () => {

    const dialog = await openSteps(stubClient({}), DOCUMENT, SEPARATIONS_OMITTABLE_WRITES);
    await dialog.press("UCPath transaction");
    const label = [...document.body.querySelectorAll("label")]
      .find((candidate) => (candidate.textContent ?? "").trim() === "Approval status");
    assert.ok(label !== undefined, "the enum field drew no label");
    const select = document.getElementById(label.htmlFor);
    assert.ok(select instanceof HTMLButtonElement && select.getAttribute("role") === "combobox");
    assert.equal(select.dataset.value, "", "an approval status was chosen for the operator");
    await act(async () => select.click());
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.deepEqual(options.map(option => option.dataset.value), ["", "Approved", "Manually Processed", "Pending"]);
    assert.equal(options.filter(option => option.getAttribute("aria-selected") === "true").length, 1);
    assert.equal(options.find(option => option.getAttribute("aria-selected") === "true")?.dataset.value, "");
    await act(async () => select.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

  });
});

describe("Start is not sent while an omitted step's form does not parse", () => {
  afterEach(cleanup);

  it("holds the Steps stage, draws the declared refusal, and never asks the server", async () => {

    let asked = 0;
    const dialog = await openSteps(stubClient({
      submitStartPlan: async () => {
        asked += 1;
        return separationsPlan(["kronos-timecard"]);
      },
    }));
    await dialog.press("Kronos timecard");
    await dialog.fill("Last day worked", "6/30/2026");
    await dialog.fill("Separation date", "07/01/2026");

    assert.equal(dialog.disabled("Start live run"), true, "Start stayed on with an unparsable fact");
    assert.equal(dialog.stage(), "Steps", "an unparsable fact reached the server");
    assert.equal(asked, 0, "the dialog asked the server for a plan it knew would be refused");
    assert.equal(document.body.querySelectorAll('[role="alert"]').length, 1, "the refusal was not drawn as one alert");
    assert.ok(dialog.text().includes("Last day worked must be a valid date in MM/DD/YYYY format."), "the first failure was not drawn");

    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.press("Start live run");
    assert.equal(asked, 1);
  });
});

describe("Enter in a manual-values editor", () => {
  afterEach(cleanup);

  it("stays in the editor and never launches a run, even when every fact is valid", async () => {
    let asked = 0;
    const dialog = await openSteps(stubClient({
      submitStartPlan: async () => {
        asked += 1;
        return separationsPlan(["kronos-timecard", "ucpath-transaction"]);
      },
    }), DOCUMENT, SEPARATIONS_OMITTABLE_WRITES);
    await dialog.press("UCPath transaction");
    await dialog.press("Kronos timecard");
    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.fill("Separation date", "07/01/2026");
    await dialog.fill("UCPath transaction number", "T1234567");
    await dialog.fill("Approval status", "Approved");
    assert.equal(dialog.disabled("Start live run"), false, "the facts are valid, so Start is available");
    const label = [...document.querySelectorAll("label")].find(candidate => candidate.textContent?.trim() === "UCPath transaction number");
    const editor = label === undefined ? null : label.control ?? label.querySelector("input");
    assert.ok(editor?.closest('[aria-labelledby="run-start-steps"]'), "the fact's editor is inside Steps");
    assert.equal(await dialog.enter({ on: editor ?? undefined }), false, "Enter in the editor does nothing");
    assert.equal(asked, 0, "no plan was asked for");
  });
});

describe("Options while a run is starting", () => {
  afterEach(cleanup);
  const dryRunnable = () => {
    const base = SEPARATIONS_WORKFLOWS.find(workflow => workflow.workflowId === "separations");
    assert.ok(base?.inputRun.state === "present");
    const typed = { ...base, launchModes: { state: "live" as const, supportsDryRun: true },
    inputRun: { state: "present" as const, surface: { ...base.inputRun.surface, supportsDryRun: true } } };
    return { workflows: SEPARATIONS_WORKFLOWS.map(workflow => workflow.workflowId === typed.workflowId ? typed : workflow), panelWorkflowId: "separations" };
  };
  const optionSwitch = (name: string) => [...document.body.querySelectorAll<HTMLElement>('[role="switch"], [role="checkbox"]')]
    .find(node => node.getAttribute("aria-label") === name || node.closest(".ds-run-row")?.textContent?.includes(name) === true);

  it("does not launch from Enter on a focused switch", async () => {
    let planned = 0, launched = 0;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => { planned += 1; return separationsPlan(); },
      executeCommand: async () => { launched += 1; return APPLIED; },
    }), dryRunnable());
    await dialog.type(DOCUMENT);
    await dialog.press("Next");
    const dryRun = optionSwitch("Dry run"); assert.ok(dryRun, "the Dry run switch");
    assert.equal(await dialog.enter({ on: dryRun }), false, "Enter on the switch is left to the switch");
    assert.equal(planned, 0, "no plan was asked for");
    assert.equal(launched, 0, "no launch was sent");
  });

  it("locks Priority and Dry run while the command is out and settles a delayed applied reply", async () => {
    let release: ((result: CommandResult) => void) | undefined;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => separationsPlan(),
      executeCommand: async () => new Promise<CommandResult>(resolve => { release = resolve; }),
    }), dryRunnable());
    await dialog.type(DOCUMENT);
    await dialog.press("Next");
    await dialog.press("Start live run");
    const settleCommand = release; assert.ok(settleCommand !== undefined, "the dialog never called executeCommand");
    for (const name of ["Priority", "Dry run"]) {
      const node = optionSwitch(name); assert.ok(node, name);
      assert.equal(node.hasAttribute("disabled") || node.getAttribute("aria-disabled") === "true", true, `${name} is locked while the command is out`);
      await act(async () => node.click());
    }
    await act(async () => { settleCommand(APPLIED); await Promise.resolve(); });
    for (let wait = 0; wait < 4; wait += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.deepEqual(closed, [false], "the delayed applied reply dismissed the modal");
    assert.equal(window.sessionStorage.length, 0, "the applied submission cleared durable recovery");
  });
});

describe("the request carries the operator's omissions", () => {
  afterEach(cleanup);

  it("sends one entry per omitted step, in timeline order, with the typed facts", async () => {

    let submitted: unknown;
    const dialog = await openSteps(stubClient({
      submitStartPlan: async (input) => {
        submitted = input;
        return separationsPlan(["kronos-timecard", "ucpath-transaction"]);
      },
    }), DOCUMENT, SEPARATIONS_OMITTABLE_WRITES);
    await dialog.press("UCPath transaction");
    await dialog.press("Kronos timecard");
    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.fill("Separation date", "07/01/2026");
    await dialog.fill("UCPath transaction number", "T1234567");
    await dialog.fill("Approval status", "Approved");
    await dialog.press("Start live run");

    const request = StartPlanSubmissionSchema.parse(submitted);
    assert.deepEqual(request.stepOmissions, [
      { step: "kronos-timecard", facts: { lastDayWorked: "06/30/2026", separationDate: "07/01/2026" } },
      { step: "ucpath-transaction", facts: { transactionNumber: "T1234567", approvalStatus: "Approved" } },
    ], "the omissions must ride in TIMELINE order, whatever order the boxes were pressed in");
    assert.ok(
      !(request.selectedStepKeys ?? []).includes("kronos-timecard"),
      "an omitted step was still selected",
    );

    assert.ok(dialog.text().includes("6 of 8 included"));
  });

  it("sends no omissions at all when the operator omitted nothing", async () => {
    let submitted: unknown;
    const dialog = await openSteps(stubClient({
      submitStartPlan: async (input) => {
        submitted = input;
        return separationsPlan();
      },
    }));
    await dialog.press("Start live run");
    const request = StartPlanSubmissionSchema.parse(submitted);
    assert.equal(request.stepOmissions, undefined, "an empty omission list still rode the wire");
  });
});

describe("a plan that omits a different set cannot be started", () => {
  afterEach(cleanup);

  it("refuses Start and says which set each side named", async () => {

    const dialog = await openSteps(stubClient({
      submitStartPlan: async () => separationsPlan(["kuali-finalization"]),
    }));
    await dialog.press("Kronos timecard");
    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.fill("Separation date", "07/01/2026");
    await dialog.press("Start live run");
    assert.equal(dialog.stage(), "Steps");

    assert.ok(dialog.text().includes("but the plan omits"));
    assert.equal(document.querySelector('footer [role="alert"]')?.textContent, "You omitted Kronos timecard, but the plan omits Kuali finalization");
    assert.doesNotMatch(dialog.text(), /kronos-timecard|kuali-finalization/u);
    assert.equal(dialog.disabled("Start live run"), true, "a plan for a different run was startable");
  });

  it("starts when the plan names exactly the set the dialog sent", async () => {
    let sent = 0;
    const dialog = await openSteps(stubClient({
      submitStartPlan: async () => separationsPlan(["kronos-timecard"]),
      executeCommand: async () => { sent += 1; return APPLIED; },
    }));
    await dialog.press("Kronos timecard");
    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.fill("Separation date", "07/01/2026");
    await dialog.press("Start live run");
    assert.ok(!dialog.text().includes("but the plan omits"));
    assert.equal(sent, 1);
  });
});

describe("typed facts describe ONE subject", () => {
  afterEach(cleanup);

  it("does not offer an omission for a box that would create several runs", async () => {

    const dialog = await openSteps(stubClient({}), "4502; 4510");
    assert.equal(
      dialog.disabled("Kronos timecard"),
      true,
      "a multi-subject box still offered to omit a step",
    );
    assert.ok(dialog.text().includes("One person only."), dialog.text());
  });

  it("keeps a step done by hand on when a skipped read reaches it, and holds Start until it is turned off", async () => {
    const dialog = await openSteps(stubClient({}));
    await dialog.press("Kuali extraction");
    assert.ok(dialog.text().includes("5 of 8 included"), `a skipped read turned a form action off as if it were done by hand: ${dialog.text()}`);
    assert.equal(dialog.disabled("Kuali finalization"), false);
    assert.ok(dialog.text().includes("Needs Kuali extraction. Turn off if done by hand."), dialog.text());
    assert.ok(dialog.text().includes("Turn off Kuali finalization if done by hand."), dialog.text());
    await dialog.press("Kuali finalization");
    assert.ok(dialog.text().includes("4 of 8 included"), dialog.text());
    assert.ok(!dialog.text().includes("Turn off Kuali finalization if done by hand."), dialog.text());
    assert.ok(dialog.text().includes("Done outside Relay."), dialog.text());
  });

  it("lets several people skip a step done by hand, which types nothing", async () => {
    const dialog = await openSteps(stubClient({}), "4502; 4510");
    assert.equal(dialog.disabled("Kuali finalization"), false);
    await dialog.press("Kuali finalization");
    assert.ok(dialog.text().includes("Done outside Relay."), dialog.text());
    assert.ok(!dialog.text().includes("Typed values fit one person"), dialog.text());
    assert.equal(dialog.disabled("Start live run"), false);
  });
});

describe("a forced step is unchecked and LOCKED while the choice that forces it stands", () => {
  afterEach(cleanup);

  it("names the forced step up front, drags it out, locks it, and puts it back", async () => {

    let submitted: unknown;
    const dialog = await openDialog(stubClient({
      submitStartPlan: async (input) => {
        submitted = input;
        return separationsPlan(["kronos-timecard", "ucpath-transaction"]);
      },
    }), CASCADING_SEPARATIONS);
    await dialog.type(DOCUMENT);
    await dialog.press("Next");
    await dialog.press("Customize steps");
    await dialog.press("Next");

    assert.ok(dialog.text().includes("Also omits: UCPath transaction"));
    assert.equal(dialog.disabled("UCPath transaction"), false);

    await dialog.press("Kronos timecard");
    assert.ok(dialog.text().includes("6 of 8 included"), dialog.text());
    assert.equal(dialog.disabled("UCPath transaction"), true, "the forced row stayed pressable");
    assert.ok(dialog.text().includes("Omitted with Kronos timecard."));

    await dialog.press("UCPath transaction");
    assert.ok(dialog.text().includes("6 of 8 included"));

    await dialog.fill("Last day worked", "06/30/2026");
    await dialog.fill("Separation date", "07/01/2026");
    await dialog.fill("UCPath transaction number", "T1234567");
    await dialog.fill("Approval status", "Manually Processed");
    await dialog.press("Start live run");
    const request = StartPlanSubmissionSchema.parse(submitted);
    assert.deepEqual(request.stepOmissions?.map(({ step }) => step), ["kronos-timecard", "ucpath-transaction"]);

    await vi.waitFor(() => assert.equal(dialog.disabled("Kronos timecard"), false), { timeout: 10_000 });
    await dialog.press("Kronos timecard");
    assert.ok(dialog.text().includes("8 of 8 included"), "undoing the choice left the forced step out");
    assert.equal(dialog.disabled("UCPath transaction"), false);
  });
});
