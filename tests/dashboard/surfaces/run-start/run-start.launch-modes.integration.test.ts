// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { StartPlanRequestSchema } from "../../../../src/models/dashboard/start-plan.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { RUN_DIALOG_RERUN_SOURCE } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";
import { typed, snapshot, settleAll, planFor } from "./run-start.dialog-plan.js";

const h = createRunStartDialogHarness();
afterEach(h.cleanup);

const previewOnly = { ...typed, launchModes: { state: "preview-only" as const, supportsDryRun: true as const,
  reason: "Saved transaction cannot be verified.", stopPoint: "Dry run stops before Save." } };
const live = { ...typed, launchModes: { state: "live" as const, supportsDryRun: true } };

it.each(["installed", "sample"] as const)("requires an explicit preview choice in %s", async access => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: planned, executeCommand: executed }),
    { workflows: [previewOnly], panelWorkflowId: typed.workflowId }, undefined,
    child => createElement(DashboardAccessContext.Provider, { value: access }, child));
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.match(dialog.text(), /Dry run stops before Save/u);
  assert.match(dialog.text(), /Saved transaction cannot be verified/u);
  assert.equal(h.buttons().some(button => h.buttonName(button) === "Start live run"), false);
  assert.equal(dialog.disabled("Start dry run"), true);
  await dialog.press("Start dry run");
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.equal(planned.mock.calls.length, 0);
  const toggle = [...document.querySelectorAll<HTMLElement>('[role="switch"]')].find(node => node.closest("label")?.textContent?.includes("Dry run"));
  assert.ok(toggle);
  await act(async () => { toggle.focus(); toggle.click(); });
  assert.equal(document.activeElement, toggle);
  assert.equal(dialog.disabled("Start dry run"), access === "sample");
  await dialog.press("Start dry run");
  await settleAll();
  assert.equal(planned.mock.calls.length, access === "installed" ? 1 : 0);
  if (access === "installed") assert.equal(StartPlanRequestSchema.parse(planned.mock.calls[0][0]).dryRun, true);
  else assert.equal(executed.mock.calls.length, 0);
});

it("blocks a stale live choice and unknown support after the catalog changes", async () => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const dialog = await h.openDialog(h.stubClient({ submitStartPlan: planned, executeCommand: executed }),
    { workflows: [live], panelWorkflowId: typed.workflowId });
  await dialog.type(h.TYPED);
  await dialog.press("Next");
  await settleAll();
  assert.equal(dialog.disabled("Start live run"), false);
  for (const flow of [previewOnly, { ...live, launchModes: undefined }]) {
    await dialog.rerender({ catalog: buildWorkflowCatalog([flow], { [flow.workflowId]: "served" }) });
    assert.equal(await dialog.enter({ on: document.body }), false);
    assert.equal(h.buttons().some(button => /^Start .*run$/u.test(h.buttonName(button)) && !button.disabled && button.getAttribute("data-disabled") === null), false);
  }
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
});

it("opens a live one-click Rerun for review when only preview is supported", async () => {
  const planned = vi.fn(async (request: unknown) => planFor(request));
  const executed = vi.fn(async () => h.APPLIED);
  const read = vi.fn(async () => ({ state: "available" as const, snapshot: RerunValuesSnapshotSchema.parse({ ...snapshot,
    source: { ...snapshot.source, outcome: "done" } }) }));
  const dialog = await h.openDialog(h.stubClient({ rerunValues: read, submitStartPlan: planned, executeCommand: executed }),
    { workflows: [previewOnly], panelWorkflowId: typed.workflowId, rerunSource: RUN_DIALOG_RERUN_SOURCE, rerunInOneClick: true });
  await settleAll();
  assert.equal(read.mock.calls.length, 1);
  if (dialog.stage() === "Steps") await dialog.press("Next");
  assert.match(dialog.text(), /Dry run stops before Save/u);
  assert.equal(dialog.disabled("Start dry run"), true);
  assert.equal(await dialog.enter({ on: document.body }), false);
  assert.deepEqual([planned.mock.calls, executed.mock.calls], [[], []]);
});
