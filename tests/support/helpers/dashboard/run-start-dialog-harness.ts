import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { FixtureCommandBinding } from "./command-binding.js";
import type { RerunLaunchSource } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { servedFixtureSources } from "./mock-world/workflow-composition.js";
import assert from "node:assert/strict";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { RunStartDialog, type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { dialogFixtures } from "./run-start-dialog-fixtures.js";
import { dialogControls, type OpenDialog, planIsDrawn, settle, buttons, buttonName, chooseReference, chooseWorksheets } from "./run-start-dialog-controls.js";

function installMeasurements() {
  class MeasurementFreeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  class ZeroDOMRect {
    readonly x = 0;
    readonly y = 0;
    readonly width = 0;
    readonly height = 0;
    readonly top = 0;
    readonly left = 0;
    readonly right = 0;
    readonly bottom = 0;
    static fromRect(): ZeroDOMRect {
      return new ZeroDOMRect();
    }
    toJSON(): Readonly<Record<string, number>> {
      return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
    }
  }

  Reflect.set(globalThis, "ResizeObserver", MeasurementFreeResizeObserver);
  Reflect.set(globalThis, "DOMRect", ZeroDOMRect);
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

}

function mountDialog() {
  let mounted: Root | undefined;

  async function cleanup(): Promise<void> {
    window.sessionStorage.clear();
    const root = mounted;
    mounted = undefined;
    if (root !== undefined) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.replaceChildren();
  }

  async function render(element: ReactElement): Promise<void> {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted = root;
    await act(async () => {
      root.render(element);
    });
  }

  return { cleanup, render, current: () => mounted };
}

function dialogSession(fixtures: ReturnType<typeof dialogFixtures>) {
  const { ACTOR_ID, WORKFLOW_ID, WORKFLOWS } = fixtures;
  const { cleanup, render, current } = mountDialog();
  const closed: boolean[] = [];
  const intakeHandoffs: { workflowId: string; intakeSessionId: string }[] = [];

  async function openDialog(
    client: DashboardClient,
    catalogue: Readonly<{ workflows: readonly RunStartWorkflow[]; panelWorkflowId: string; rerunSource?: RerunLaunchSource; rerunInOneClick?: boolean }> = {
      workflows: WORKFLOWS,
      panelWorkflowId: WORKFLOW_ID,
    },
    onApplied: (workflowId: string) => void = () => undefined,
    wrap: (dialog: ReactElement) => ReactElement = dialog => dialog,
  ): Promise<OpenDialog> {
    intakeHandoffs.length = 0; closed.length = 0;
    const workflows = catalogue.workflows.map(flow => Object.hasOwn(flow, "launchModes") ? flow : { ...flow, launchModes: { state: "live" as const,
      supportsDryRun: flow.inputRun.state === "present" && flow.inputRun.surface.supportsDryRun === true || flow.uploadRun?.supportsDryRun === true } });
    const catalog = buildWorkflowCatalog(workflows, servedFixtureSources(workflows));
    const dialogElement = (extra: Partial<ComponentProps<typeof RunStartDialog>>) => wrap(createElement(ToastProvider, { children: createElement(DashboardClientProvider, {
      client,
      children: createElement(FixtureCommandBinding, { actorId: ACTOR_ID, children: createElement(RunStartDialog, {
        open: true,
        onOpenChange: next => closed.push(next),
        catalog,
        panelWorkflowId: catalogue.panelWorkflowId,
        actorId: ACTOR_ID,
        rerun: catalogue.rerunSource === undefined ? undefined : { source: catalogue.rerunSource, oneClick: catalogue.rerunInOneClick },
        onApplied,
        ...extra,
      }) }),
    }) }));
    await render(dialogElement({}));
    const rerender = async (extra: Partial<ComponentProps<typeof RunStartDialog>>): Promise<void> => {
      const mounted = current();
      assert.ok(mounted, "the dialog is mounted");
      const root = mounted;
      await act(async () => { root.render(dialogElement(extra)); });
      for (let wait = 0; wait < 6; wait += 1) await settle();
    };

    return dialogControls(rerender);
  }
  return { cleanup, openDialog, closed, intakeHandoffs };
}

export function createRunStartDialogHarness() {
  installMeasurements();
  const fixtures = dialogFixtures();
  const { stubClient, planResponse, CONFLICT, TYPED } = fixtures;
  const session = dialogSession(fixtures);
  const { openDialog, closed } = session;
  async function reachResult(): Promise<OpenDialog> {
    const dialog = await openDialog(stubClient({
      submitStartPlan: async () => planResponse("5a000000-0000-4000-8000-000000000001"),
      executeCommand: async () => CONFLICT,
    }));
    await dialog.type(TYPED);
    await dialog.press("Next");
    assert.equal(dialog.stage(), "Start");
    await dialog.press("Start run");
    assert.equal(closed.at(-1), false);
    return dialog;
  }

  return { ...session, ...fixtures, planIsDrawn, reachResult, settle, buttons, buttonName, chooseReference, chooseWorksheets };
}
