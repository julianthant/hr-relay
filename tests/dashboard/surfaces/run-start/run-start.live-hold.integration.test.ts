// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import type { DashboardAccess } from "../../../../src/dashboard/state/dashboard-access-model.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema } from "../../../../src/models/dashboard/rerun-warning.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { CommandResultSchema, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { descriptor, h, planFor, settleAll, settleLong, snapshot, typed } from "./run-start.dialog-plan.js";

afterEach(async () => {
  await h.cleanup();
  vi.useRealTimers();
});

const REASON = "Live new hires cannot be verified";
const STOP = "Stops before saving an I-9 profile or submitting a hire";
const UNSUPPORTED = "Cannot verify how this workflow can start";
const START_HINT = "Turn on Dry run to start";
const RERUN_HINT = "Use Start run for a dry run";
const SAMPLE = "Sample dashboard is read-only.";

assert.ok(descriptor?.surfaces.inputRun);
const held: RunStartWorkflow = { ...typed, launchHold: { state: "preview-only", supportsDryRun: true, reason: REASON, stopPoint: STOP } };
const heldWithoutDryRun: RunStartWorkflow = { ...held, launchHold: { state: "unverified", supportsDryRun: false, reason: UNSUPPORTED },
  inputRun: { state: "present", surface: { ...descriptor.surfaces.inputRun, supportsDryRun: false } } };
const sourceOf = (dryRun: boolean) => RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, outcome: "done", dryRun } });
const catalogOf = (workflow: RunStartWorkflow) => buildWorkflowCatalog([workflow], servedFixtureSources([workflow]));
const alerts = () => [...document.querySelectorAll('.launch-dialog [role="alert"]')].map(notice => notice.textContent);
const offersLive = () => h.buttons().some(button => h.buttonName(button).startsWith("Start live run"));

type Rerun = Readonly<{ dryRun: boolean; inOneClick: boolean }>;
async function open(workflow: RunStartWorkflow, options: Readonly<{ served?: Partial<DashboardClient>; rerun?: Rerun; access?: DashboardAccess }> = {}) {
  const { served = {}, rerun, access = "installed" } = options;
  const plans: boolean[] = [], commands: unknown[] = [], warningChecks: unknown[] = [];
  const dialog = await h.openDialog(h.stubClient({
    submitStartPlan: async request => {
      plans.push(StartPlanRequestSchema.parse(request).dryRun);
      return planFor(request);
    },
    executeCommand: async command => {
      commands.push(command);
      return h.APPLIED;
    },
    rerunValues: async () => ({ state: "available", snapshot: sourceOf(rerun?.dryRun ?? false) }),
    previewRerunWarnings: async request => {
      const { source } = RerunWarningRequestSchema.parse(request);
      warningChecks.push(source);
      return RerunWarningWireSchema.parse({ workflowId: workflow.workflowId, rerun: { source, warningDigest: h.HASH, warnings: [] } });
    },
    ...served,
  }), { workflows: [workflow], panelWorkflowId: workflow.workflowId,
    ...(rerun === undefined ? {} : { rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: rerun.inOneClick }) },
  undefined, child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await settleAll();
  const times = (sentence: string) => dialog.text().split(sentence).length - 1;
  const review = async () => {
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    await settleAll();
    assert.equal(dialog.stage(), "Start");
  };
  return { dialog, plans, commands, warningChecks, times, review };
}

function dryRunSwitch(): HTMLInputElement {
  const found = [...document.querySelectorAll<HTMLInputElement>('[role="switch"]')]
    .find(node => node.closest("label")?.querySelector(".ds-switch-copy > span")?.textContent === "Dry run");
  assert.ok(found);
  return found;
}

it("explains the hold on Input and at review, then starts only the chosen dry run from the keyboard", async () => {
  const { dialog, plans, commands, times, review } = await open(held);
  assert.equal(dialog.stage(), "Input");
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);

  await review();
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  assert.equal(times(START_HINT), 1);
  const note = document.getElementById(dryRunSwitch().getAttribute("aria-describedby") ?? "");
  assert.equal(note?.textContent, `${REASON}. ${STOP}`);
  assert.equal(dryRunSwitch().checked, false);
  assert.deepEqual([dialog.disabled("Start run"), offersLive()], [true, false]);
  await dialog.press("Start run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([plans, commands], [[], []]);

  await dialog.press("Dry run");
  assert.equal(times(START_HINT), 0);
  assert.equal(document.activeElement === dryRunSwitch(), true);
  assert.equal(dialog.disabled("Start dry run"), false);

  await dialog.press("1 Input");
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  await dialog.press("Next");
  assert.equal(dryRunSwitch().checked, true);
  assert.equal(await dialog.enter({ on: document.body }), true);
  await settleLong();
  assert.deepEqual(plans, [true]);
  assert.equal(commands.length, 1);
  assert.deepEqual(h.closed, [false]);
});

it("holds the way to Steps until the operator chooses the dry run", async () => {
  const { dialog, plans, times, review } = await open(held);
  await review();
  await dialog.press("Customize steps");
  assert.equal(dialog.disabled("Next"), true);
  await dialog.press("Dry run");
  assert.equal(dialog.disabled("Next"), false);
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  assert.deepEqual(plans, []);
});

it("offers no start and promises no preview when a held workflow has no dry run", async () => {
  const { dialog, plans, commands, times, review } = await open(heldWithoutDryRun);
  assert.deepEqual([times(REASON), times(UNSUPPORTED), times(STOP)], [0, 1, 0]);
  await review();
  assert.deepEqual([times(REASON), times(UNSUPPORTED), times(STOP)], [0, 1, 0]);
  assert.equal(dialog.disabled("Start run"), true);
  await dialog.press("Start run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([plans, commands], [[], []]);
});

it.each([true, false])("stops a live rerun before any request and shows the preview boundary, one click = %s", async inOneClick => {
  const { dialog, plans, commands, warningChecks, times } = await open(held, { rerun: { dryRun: false, inOneClick } });
  await settleLong();
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  assert.equal(times(RERUN_HINT), 1);
  const action = inOneClick ? "Start run" : "Next";
  assert.equal(dialog.stage(), inOneClick ? "Start" : "Steps");
  assert.deepEqual([dialog.disabled(action), offersLive()], [true, false]);
  await dialog.press(action);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([plans, commands, warningChecks], [[], [], []]);
});

it("reruns a held dry run and shows where it stops at both stages", async () => {
  const { dialog, plans, commands, times } = await open(held, { rerun: { dryRun: true, inOneClick: false } });
  assert.equal(times(RERUN_HINT), 0);
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  await dialog.press("Next");
  await settleAll();
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  await dialog.press("Start dry run");
  await settleLong();
  assert.deepEqual(plans, [true]);
  assert.equal(commands.length, 1);
  assert.deepEqual(h.closed, [false]);
});

it("never sends a held dry run source to a live start when dry run support is gone", async () => {
  const { dialog, plans, times } = await open(heldWithoutDryRun, { rerun: { dryRun: true, inOneClick: true } });
  await settleLong();
  assert.deepEqual([times(REASON), times(UNSUPPORTED), times("for a live run")], [0, 1, 0]);
  assert.equal(dialog.disabled("Start run"), true);
  assert.deepEqual(plans, []);
});

it("drops a pending live plan when the hold arrives and starts nothing when it lifts", async () => {
  const pending = Promise.withResolvers<void>();
  let asked = 0;
  const { dialog, commands, times, review } = await open(typed, { served: { submitStartPlan: async request => {
    asked += 1;
    await pending.promise;
    return planFor(request);
  } } });
  await review();
  assert.equal(times(REASON), 0);
  await dialog.press("Start live run");
  assert.deepEqual([asked, offersLive()], [1, true]);

  await dialog.rerender({ catalog: catalogOf(held) });
  await act(async () => { pending.resolve(); });
  await settleLong();
  assert.deepEqual([times(REASON), times(STOP)], [1, 1]);
  assert.equal(dryRunSwitch().checked, false);
  assert.deepEqual([dialog.disabled("Start run"), offersLive()], [true, false]);

  await dialog.rerender({ catalog: catalogOf(typed) });
  await settleLong();
  assert.equal(times(REASON), 0);
  assert.equal(dialog.disabled("Start live run"), false);
  assert.deepEqual([asked, commands], [1, []]);
});

it("does not rebuild an expired live plan once the hold has arrived", async () => {
  const reply = Promise.withResolvers<CommandResult>();
  const { dialog, plans, times, review } = await open(typed, { served: { executeCommand: () => reply.promise } });
  await review();
  await dialog.press("Start live run");
  await settleLong();
  assert.deepEqual(plans, [false]);

  await dialog.rerender({ catalog: catalogOf(held) });
  await act(async () => {
    reply.resolve(CommandResultSchema.parse({ state: "rejected", commandId: "3a000000-0000-4000-8000-000000000003",
      code: "RUN_START_PLAN_EXPIRED", message: "The plan expired." }));
  });
  await settleLong();
  assert.deepEqual(plans, [false]);
  assert.equal(times(STOP), 1);
  assert.deepEqual([dialog.disabled("Start run"), offersLive()], [true, false]);
});

it("sends no live start when the hold arrives while Relay looks up an earlier start", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const lookup = Promise.withResolvers<void>();
  const plans: boolean[] = [], commands: unknown[] = [];
  let lookedUp = 0;
  const { dialog, times, review } = await open(typed, { served: {
    submitStartPlan: async request => {
      const plan = planFor(request);
      plans.push(plan.dryRun);
      return StartPlanWireSchema.parse({ ...plan, startPlanId: `5a000000-0000-4000-8000-00000000000${String(plans.length)}` });
    },
    executeCommand: async command => {
      commands.push(command);
      throw new Error("connection lost");
    },
    startCommandResult: async () => {
      if (plans.length === 2) {
        lookedUp += 1;
        await lookup.promise;
      }
      return { state: "unavailable" };
    },
  } });
  await review();
  await dialog.press("Dry run");
  await dialog.press("Start dry run");
  await settleAll();
  await tick(3_000);
  assert.equal(commands.length, 1);
  assert.equal(dialog.disabled("Start dry run"), false);

  await dialog.press("Dry run");
  await dialog.press("Start live run");
  await settleAll();
  await tick(0);
  assert.deepEqual([plans, lookedUp, offersLive()], [[true, false], 1, true]);

  await dialog.rerender({ catalog: catalogOf(held) });
  assert.deepEqual([dialog.disabled("Start run"), offersLive()], [true, false]);
  await act(async () => { lookup.resolve(); });
  await settleAll();
  await tick(0);
  assert.deepEqual([plans, commands.length, lookedUp], [[true, false], 1, 1]);
  assert.deepEqual([times(REASON), times(STOP), dryRunSwitch().checked], [1, 1, false]);
  assert.deepEqual([dialog.disabled("Start run"), offersLive()], [true, false]);
});

it("keeps the sample and spreadsheet explanations separate from the hold", async () => {
  const { dialog, plans, commands, times, review } = await open(held, { access: "sample" });
  assert.deepEqual([times(REASON), alerts()], [1, []]);
  await review();
  assert.equal(times(START_HINT), 0);
  assert.deepEqual([times(REASON), alerts()], [1, [SAMPLE]]);
  await dialog.press("Dry run");
  assert.deepEqual([times(REASON), alerts()], [1, [SAMPLE]]);
  assert.equal(dialog.disabled("Start dry run"), true);

  const spreadsheet = "Add a roster spreadsheet first.";
  await dialog.rerender({ catalog: catalogOf(held).map(entry => ({ ...entry, launch: { state: "unavailable" as const, label: "Unavailable", reason: spreadsheet } })) });
  const picked = document.querySelector(`.launch-dialog [aria-description="${spreadsheet}"]`);
  assert.deepEqual([times(REASON), picked?.getAttribute("aria-label")], [0, typed.label]);
  assert.deepEqual([plans, commands], [[], []]);
});

it.each([false, true])("refuses an unverified rerun even with dry run support, source dry run = %s", async dryRun => {
  const workflow: RunStartWorkflow = { ...typed, launchHold: { state: "unverified", supportsDryRun: true, reason: UNSUPPORTED } };
  const { dialog, plans, commands, times } = await open(workflow, { rerun: { dryRun, inOneClick: true } });
  await settleLong();
  assert.equal(times(RERUN_HINT), 0);
  assert.deepEqual([times(UNSUPPORTED), times(STOP), offersLive()], [1, 0, false]);
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([plans, commands], [[], []]);
});

it("keeps a one-click live Rerun in review when the saved mode is outside the live allowance", async () => {
  const workflow: RunStartWorkflow = { ...typed, launchHold: {
    state: "preview-only", supportsDryRun: true, reason: REASON, stopPoint: STOP, liveInputMode: "rehire",
  } };
  const { dialog, plans, commands, warningChecks, times } = await open(workflow, { rerun: { dryRun: false, inOneClick: true } });
  await settleLong();
  assert.equal(dialog.stage(), "Start");
  assert.deepEqual([times(REASON), times(RERUN_HINT), times(STOP)], [1, 1, 1]);
  assert.equal(dialog.disabled("Start run"), true);
  assert.equal(offersLive(), false);
  assert.deepEqual([plans, commands, warningChecks], [[], [], []]);
  assert.deepEqual(h.closed, []);
});
