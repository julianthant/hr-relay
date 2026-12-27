// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler, useReducer, type ReactElement } from "react";
import { afterEach, describe, it } from "vitest";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import type { AppRouteState } from "../../../../src/dashboard/app/navigation/url-state.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { h, snapshot, typed } from "./run-start.dialog-plan.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import type { RunStartStage } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { versionTag } from "../../../../src/dashboard/surfaces/shared/status/format.js";

afterEach(h.cleanup);

const PLAN_ID = "5a000000-0000-4000-8000-000000000001";
const stageNames = (): string[] => [...document.body.querySelectorAll('ol[aria-label="Run configuration path"] li')]
  .map(item => (item.textContent ?? "").replace(/^\d+/u, "").trim());

function stageCommits() {
  const stages: { stage: string | undefined; text: string | undefined }[] = [];
  const record = () => {
    const rail = document.querySelector('ol[aria-label="Run configuration path"]');
    if (rail) stages.push({
      stage: rail.querySelector('[aria-current="step"]')?.textContent?.replace(/^\d+/u, "").trim(),
      text: document.querySelector("textarea")?.value,
    });
  };
  return {
    wrap: (child: ReactElement) => createElement(Profiler, { id: "launch", onRender: record }, child),
    expectFirst(stage: RunStartStage, text?: string) {
      assert.equal(stages[0]?.stage, stage);
      if (text !== undefined) assert.equal(stages[0]?.text, text);
      stages.length = 0;
    },
  };
}

it("selects the first reachable stage immediately on rerun and drops its Steps when returning to a new run", async () => {
  const commits = stageCommits();
  const calls: string[] = [];
  const dialog = await h.openDialog(h.stubClient({
    rerunValues: async () => ({ state: "available", snapshot }),
    submitStartPlan: async () => {
      calls.push("plan");
      return h.planResponse(PLAN_ID);
    },
    executeCommand: async () => {
      calls.push("command");
      return h.APPLIED;
    },
  }),
    { workflows: [typed], panelWorkflowId: typed.workflowId }, undefined, commits.wrap);
  commits.expectFirst("Input");
  await dialog.rerender({ rerun: { source: RUN_DIALOG_RERUN_SOURCE } });
  commits.expectFirst("Steps");
  assert.deepEqual(stageNames(), ["Steps", "Start"]);
  await dialog.rerender({ rerun: undefined });
  commits.expectFirst("Input", "");
  assert.equal(dialog.disabled("Next"), true);
  assert.deepEqual(calls, []);
  await dialog.type(h.TYPED);
  commits.expectFirst("Input");
  await dialog.press("Next");
  commits.expectFirst("Start");
  for (const primary of ["Next", "Start live run", "Next"]) {
    await dialog.press("Customize steps");
    commits.expectFirst("Start");
    assert.equal(dialog.disabled(primary), false);
  }
  await dialog.press("Next");
  commits.expectFirst("Steps");
  await dialog.press("2 Start");
  commits.expectFirst("Start");
});

it("uses the restored path immediately on Back and preserves a valid customized stage", async () => {
  const commits = stageCommits();
  let route: AppRouteState = { start: true, view: { launchStage: "Steps", launchCustomize: true } };
  function Routed({ children }: { children: ReactElement }) {
    const [, refresh] = useReducer((revision: number) => revision + 1, 0);
    return createElement(ViewNavigationProvider, { route, children, setRoute(next) {
      route = typeof next === "function" ? next(route) : next;
      refresh();
    } });
  }
  const dialog = await h.openDialog(h.stubClient({ rerunValues: async () => ({ state: "available", snapshot }) }),
    { workflows: [typed], panelWorkflowId: typed.workflowId }, undefined, child =>
      createElement(Routed, { children: commits.wrap(child) }));
  commits.expectFirst("Steps");
  route = { start: true, view: { launchStage: "Steps", launchCustomize: false } };
  await dialog.rerender({});
  commits.expectFirst("Input", "");
  assert.equal(dialog.disabled("Next"), true);
  route = { start: true, view: { launchStage: "Start", launchCustomize: false } };
  await dialog.rerender({});
  commits.expectFirst("Start");
  route = { start: true, view: { launchStage: "Steps", launchCustomize: true } };
  await dialog.rerender({});
  commits.expectFirst("Steps");
  await dialog.press("1 Input");
  commits.expectFirst("Input", "");
  await dialog.type(h.TYPED);
  commits.expectFirst("Input");
  await dialog.press("Next");
  commits.expectFirst("Start");
  await dialog.press("Customize steps");
  commits.expectFirst("Start");
  await dialog.press("Customize steps");
  commits.expectFirst("Start");
  await dialog.press("Next");
  commits.expectFirst("Steps");
  assert.equal(dialog.stage(), "Steps");
  const customized = route;
  route = { start: true, view: { launchRerun: RUN_DIALOG_RERUN_SOURCE } };
  await dialog.rerender({ rerun: { source: RUN_DIALOG_RERUN_SOURCE } });
  commits.expectFirst("Steps");
  assert.deepEqual(stageNames(), ["Steps", "Start"]);
  route = customized;
  await dialog.rerender({ rerun: undefined });
  commits.expectFirst("Steps");
  assert.equal(dialog.stage(), "Steps");
  assert.deepEqual(stageNames(), ["Input", "Start", "Steps"]);
  assert.equal(route.view?.launchCustomize, true);
  await dialog.press("1 Input");
  commits.expectFirst("Input", "");
  assert.equal(dialog.disabled("Next"), true);
});

describe("Run dialog stage contents", () => {
  function expectStage(
    dialog: Awaited<ReturnType<typeof h.openDialog>>,
    stage: RunStartStage,
    sections: readonly string[],
    primary: { label: string; disabled: boolean },
  ): void {
    assert.equal(dialog.stage(), stage);
    const modal = document.querySelector('[role="dialog"]');
    assert.ok(modal);
    const namedRegion = ':is(section, [role="region"]):is([aria-label], [aria-labelledby])';
    const visibleSections = [...modal.querySelectorAll(namedRegion)]
      .filter(region => !region.parentElement?.closest(namedRegion))
      .map(region => region.getAttribute("aria-label") ??
        document.getElementById(region.getAttribute("aria-labelledby") ?? "")?.textContent);
    assert.deepEqual(visibleSections, sections);
    const buttons = modal.querySelectorAll<HTMLButtonElement>('footer button[data-variant="primary"]');
    assert.deepEqual([...buttons].map(button => ({ label: h.buttonName(button), disabled: button.disabled })), [primary]);
  }

  it("shows inputs and disables Next until a subject is entered", async () => {
    const dialog = await h.openDialog(h.stubClient({}));
    expectStage(dialog, "Input", ["Input"], { label: "Next", disabled: true });
    await dialog.type(h.TYPED);
    assert.equal(dialog.disabled("Next"), false);
  });

  it("shows options and checks with Start run enabled after checks pass", async () => {
    const dialog = await h.openDialog(h.stubClient({}));
    await dialog.type(h.TYPED);
    await act(async () => dialog.press("Next"));
    expectStage(dialog, "Start", ["Options", "Checks"], { label: "Start run", disabled: false });
  });

  it("shows steps with Start run enabled on the customized path", async () => {
    const dialog = await h.openDialog(h.stubClient({}));
    await dialog.type(h.TYPED);
    await act(async () => dialog.press("Next"));
    await act(async () => dialog.press("Customize steps"));
    await act(async () => dialog.press("Next"));
    expectStage(dialog, "Steps", ["Steps"], { label: "Start run", disabled: false });
  });
});

describe("the Run dialog has no Confirm stage", () => {
  it("walks Start from Input to Start and a clean plan starts at once", async () => {
    const plans: unknown[] = [];
    const dialog = await h.openDialog(h.stubClient({
      submitStartPlan: async request => { plans.push(request); return h.planResponse(PLAN_ID); },
      executeCommand: async () => h.APPLIED,
    }));
    assert.deepEqual(stageNames(), ["Input", "Start"]);
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    assert.ok(!dialog.text().includes("Preview plan"));
    await dialog.press("Start run");
    assert.equal(plans.length, 1);
    assert.deepEqual(h.closed, [false], "a clean plan submits in the same press");
  });

  it("adds Steps as the last page only while Customize steps is on, and keeps the choices across Back", async () => {
    const plans: unknown[] = [];
    const dialog = await h.openDialog(h.stubClient({
      submitStartPlan: async request => { plans.push(request); return h.planResponse(PLAN_ID); },
      executeCommand: async () => h.APPLIED,
    }));
    await dialog.type(h.TYPED);
    await dialog.press("Next");
    await dialog.press("Customize steps");
    assert.deepEqual(stageNames(), ["Input", "Start", "Steps"]);
    await dialog.press("Customize steps");
    assert.deepEqual(stageNames(), ["Input", "Start"]);
    assert.ok(!dialog.text().includes("Next"), "Start run is back on the Start page");
    await dialog.press("Customize steps");
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Steps");
    await dialog.press("CRM Dates");
    await dialog.press("2 Start");
    assert.equal(dialog.stage(), "Start");
    await dialog.press("1 Input");
    await dialog.press("Next");
    await dialog.press("Next");
    await dialog.press("Start run");
    assert.equal(plans.length, 1);
    assert.deepEqual(StartPlanRequestSchema.parse(plans[0]).selectedStepKeys, ["searching", "cross-verify", "active-status", "crm-dates"]);
  });

  it("shows neither the workflow version line nor planned outputs on a stopped plan", async () => {
    const refusedPlan = { ...h.planResponse(PLAN_ID), priority: "bulk", refused: [{ entry: 2, code: "input-invalid", message: "No such person." }] };
    const dialog = await h.openDialog(h.stubClient({
      submitStartPlan: async () => refusedPlan as ReturnType<typeof h.planResponse>,
      executeCommand: async () => h.APPLIED,
    }));
    await dialog.type(`${h.TYPED}\n10000002`);
    await dialog.press("Next");
    await dialog.press("Start run");
    assert.equal(dialog.stage(), "Start", "a stopped plan stays on the last stage");
    assert.equal(document.querySelector('[data-notice][role="alert"]')?.textContent, "Cannot use 10000002");
    assert.equal(dialog.disabled("Start run"), true);
    assert.ok(!dialog.text().includes("No such person."), "the server message is not shown");
    assert.ok(!dialog.text().includes(versionTag(h.WORKFLOWS[0].version)), "the version line is retired");
    assert.ok(!dialog.text().includes("ready to queue"));
    assert.equal(document.body.querySelector('[aria-label="Run outputs"]') === null, true);
    assert.deepEqual(h.closed, []);
    await dialog.press("Start run");
    assert.deepEqual(h.closed, [], "Start stays disabled while the refusal shows; nothing is submitted");
  });
});
