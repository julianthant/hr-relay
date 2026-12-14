// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { RunWorkflowPicker } from "../../../../src/dashboard/surfaces/run-start/run-start-picker.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { WORKFLOW_SOURCES } from "../../../../src/dashboard/app/workflow-sources.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-start.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const catalog = buildWorkflowCatalog(launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows)), WORKFLOW_SOURCES);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const placeBottom = (element: Element, bottom: number) => Object.defineProperty(element, "getBoundingClientRect", { configurable: true, value: () => ({ bottom }) });

describe("the Run dialog's workflow picker", () => {
  it("keeps the list at the top on a pick and scrolls only as far as the selected row needs", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const [first, second, last] = [catalog[0], catalog[1], catalog.at(-1)];
    assert.ok(first && second && last && first.id !== last.id);
    const render = (value: string) => act(async () => root?.render(createElement(TooltipProvider, null,
      createElement(RunWorkflowPicker, { catalog, value, onChange: () => undefined, query: "", onQuery: () => undefined }))));
    await render(first.id);
    const scroller = host.querySelector<HTMLElement>(".workflow-rail-groups");
    assert.ok(scroller);
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 80 });
    placeBottom(scroller, 300);
    const row = (label: string) => {
      const button = host.querySelector(`button[aria-label="${label}"]`);
      assert.ok(button, label);
      return button;
    };
    placeBottom(row(last.label), 340);
    placeBottom(row(second.label), 250);
    await render(last.id);
    assert.equal(scroller.scrollTop, 40, "a row below the fold scrolls only by its overflow");
    placeBottom(row(last.label), 300);
    await render(first.id);
    await render(last.id);
    assert.equal(scroller.scrollTop, 0, "a row that ends exactly at the fold needs no scroll");
    scroller.scrollTop = 80;
    await render(second.id);
    assert.equal(scroller.scrollTop, 0, "a visible row returns the list to the top so the first heading shows");
    assert.equal(scroller.firstElementChild?.firstElementChild?.tagName, "H3", "the first heading is the first thing in the list, so the top leaves it unclipped");
  });
});
