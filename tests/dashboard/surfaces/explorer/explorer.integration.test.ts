// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ViewNavigationContext } from "../../../../src/dashboard/app/navigation/view-route-model.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { WorkflowExplorer } from "../../../../src/dashboard/surfaces/explorer/explorer.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { FIXTURE_EXPLORER_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-explorer.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/helpers/dashboard/mock-world/fixture-start.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class ResizeObserverStub { observe() {} disconnect() {} unobserve() {} }
Reflect.set(globalThis, "ResizeObserver", ResizeObserverStub);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const versions = new Map(FIXTURE_EXPLORER_WIRE.workflows.map(workflow => [String(workflow.id), workflow.version]));
const served = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
const catalog = buildWorkflowCatalog(served).map(entry => entry.served === undefined ? entry : { ...entry, served: { ...entry.served, version: versions.get(entry.id) ?? entry.served.version } });
const client = { workflowExplorer: async () => FIXTURE_EXPLORER_WIRE } as never;

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client }))));
  return host;
}
const click = async (node: Element | null) => { assert.ok(node instanceof HTMLElement); await act(async () => { node.focus(); node.click(); }); };
async function openPicker(host: HTMLElement) { await click(host.querySelector('[aria-label="Explorer workflow"]')); return [...document.querySelectorAll('[role="option"]')]; }
async function choose(trigger: string, value: string) {
  await click(document.querySelector(trigger));
  await click(document.querySelector(`[role="option"][data-value="${value}"]`));
}
it("lists the main workflows only; sub-workflows and mock workflows are absent", async () => {
  const host = await mount();
  const options = await openPicker(host);
  const listed = options.map(option => option.textContent?.trim());
  assert.deepEqual(listed.slice(0, 1), ["Person Lookup"]);
  for (const name of ["Separations", "Onboarding", "Emergency Contact", "I-9 Check"]) assert.ok(listed.includes(name), name);
  for (const sub of ["OCR", "OCR Page", "I-9 Lookup", "Emergency Contact member", "OnBase Emergency Contact"]) assert.ok(!listed.includes(sub), sub);
  for (const mock of ["Kronos Pay Rule", "Oath Signature", "CRM Document Download"]) assert.ok(!listed.includes(mock), mock);
  assert.ok(options.every(option => option.textContent === option.textContent?.trim()), "no indented entries");
});

it("a step's starts line naming a sub-workflow shows a main workflow that starts it", async () => {
  const host = await mount();
  await choose('[aria-label="Explorer workflow"]', "onboarding");
  const start = [...host.querySelectorAll("button")].find(button => button.textContent === "I-9 Lookup");
  assert.ok(start, "the starts line names the child");
  await click(start);
  const shown = host.querySelector('[aria-label="Explorer workflow"]')?.getAttribute("data-value") ?? "";
  assert.notEqual(shown, "i9-lookup");
  assert.ok(["onboarding", "i9-check-start"].includes(shown), "a main workflow that starts it is shown");
});

it("resets options to the new workflow's defaults when the workflow changes", async () => {
  const host = await mount();
  await choose('[aria-label="Explorer workflow"]', "person-lookup");
  const trigger = host.querySelector('[aria-labelledby="option-crmCheck"]');
  const before = trigger?.getAttribute("data-value");
  await choose('[aria-labelledby="option-crmCheck"]', before === "false" ? "true" : "false");
  assert.notEqual(host.querySelector('[aria-labelledby="option-crmCheck"]')?.getAttribute("data-value"), before);
  await choose('[aria-label="Explorer workflow"]', "separations");
  await choose('[aria-label="Explorer workflow"]', "person-lookup");
  assert.equal(host.querySelector('[aria-labelledby="option-crmCheck"]')?.getAttribute("data-value"), before);
});

it("reads the explorer wire once while moving between workflows", async () => {
  let reads = 0;
  const counting = { workflowExplorer: async () => { reads += 1; return FIXTURE_EXPLORER_WIRE; } } as never;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: counting }))));
  assert.equal(reads, 1, "mount reads once");
  await choose('[aria-label="Explorer workflow"]', "onboarding");
  await choose('[aria-label="Explorer workflow"]', "separations");
  await choose('[aria-label="Explorer workflow"]', "person-lookup");
  assert.equal(reads, 1, "a workflow switch reads nothing");
});

it("a saved choice of a sub-workflow shows the main workflow that starts it; an unknown choice shows the first", async () => {
  for (const [saved, expected] of [["ocr-page", "i9-check-start"], ["onbase", "emergency-contact"], ["not-a-workflow", "person-lookup"]] as const) {
    const navigation = { view: { explorerWorkflow: saved }, start: false, setStart() {}, update() {} };
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root?.render(createElement(ViewNavigationContext.Provider, { value: navigation }, createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client })))));
    assert.equal(host.querySelector('[aria-label="Explorer workflow"]')?.getAttribute("data-value"), expected, saved);
    await act(async () => root?.unmount());
    root = undefined;
    host.remove();
  }
});

it("while the definitions are first read, shows the heading and picker and no guessed run options or steps", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const pending = { workflowExplorer: () => new Promise<never>(() => {}) } as never;
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: pending }))));
  const frame = host.querySelector('[role="status"][aria-busy="true"][aria-label="Loading workflow definition"]');
  assert.ok(frame, "a labelled loading region, so startup still waits for it");
  assert.ok(host.querySelector('[aria-label="Explorer workflow"]'), "the picker stays usable above it");
  assert.equal(frame.childElementCount, 0);
  assert.equal(host.querySelector('[data-slot="skeleton"]') === null, true);
});

it("keeps the workflow picker mounted, focus included, when the definitions arrive", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  let settle!: (wire: typeof FIXTURE_EXPLORER_WIRE) => void;
  const pending = { workflowExplorer: () => new Promise<typeof FIXTURE_EXPLORER_WIRE>(resolve => { settle = resolve; }) } as never;
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: pending }))));
  const picker = host.querySelector<HTMLSelectElement>('[aria-label="Explorer workflow"]');
  assert.ok(picker);
  picker.focus();
  await act(async () => { settle(FIXTURE_EXPLORER_WIRE); });
  assert.equal(host.querySelector('[aria-label="Loading workflow definition"]') === null, true);
  assert.ok(host.querySelector("#run-options"), "the spec replaced the busy region");
  assert.equal(host.querySelector('[aria-label="Explorer workflow"]') === picker, true, "the same picker node");
  assert.equal(document.activeElement === picker, true);
});

it("opens on the workflow the address names until the operator picks another", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client, startingWorkflow: "onboarding" }))));
  const shown = () => host.querySelector('[aria-label="Explorer workflow"]')?.getAttribute("data-value");
  assert.equal(shown(), "onboarding");
  await choose('[aria-label="Explorer workflow"]', "separations");
  assert.equal(shown(), "separations");
});

it("exposes the workflow definition as a named section with a scripted focus target", async () => {
  const host = await mount();
  const definition = host.querySelector<HTMLElement>('section[aria-label="Workflow definition"]');
  assert.ok(definition);
  assert.ok(definition.matches('[tabindex="-1"].ds-focus'));
  const picker = host.querySelector<HTMLElement>('[aria-label="Explorer workflow"]');
  assert.ok(picker?.tabIndex === 0);
  definition.focus();
  assert.equal(document.activeElement === definition, true);
});

it.each([
  "recover", "passive refusal", "move focus before failure", "move focus", "leave view",
] as const)("keeps Explorer retry focus scoped to the active read: %s", async mode => {
  const first = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const second = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const third = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const refresh = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const reads = [first, second, third, refresh];
  const delayed = { workflowExplorer: () => reads.shift()!.promise } as never;
  const host = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: delayed }))));
  const retry = () => [...host.querySelectorAll("button")].find(button => button.textContent === "Retry")!;
  await act(async () => first.reject(new Error("synthetic initial failure")));
  assert.equal(host.querySelectorAll('[role="alert"]').length, 1);
  assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /workflow definition/i);
  await click(retry());
  const region = host.querySelector('[aria-label="Workflow definition"]');
  assert.ok(region);
  assert.equal(document.activeElement === region, true);
  const picker = host.querySelector<HTMLElement>('[aria-label="Explorer workflow"]')!;
  if (mode === "move focus before failure") picker.focus();
  await act(async () => second.reject(new Error("synthetic repeated failure")));
  assert.equal(host.querySelectorAll('[role="alert"]').length, 1);
  assert.equal(document.activeElement === (mode === "move focus before failure" ? picker : retry()), true);
  await click(retry());
  if (mode === "move focus") picker.focus();
  if (mode === "leave view") outside.focus();
  if (mode === "leave view") await act(async () => root?.render(null));
  await act(async () => third.resolve(FIXTURE_EXPLORER_WIRE));
  if (mode === "passive refusal") {
    assert.equal(document.activeElement === region, true);
    await act(async () => dropKeptResults(delayed));
    assert.equal(reads.length, 0, "a passive refresh started");
    await act(async () => refresh.reject(new Error("synthetic passive failure")));
    assert.equal(document.activeElement === region, true);
    assert.equal(host.querySelectorAll('[role="alert"]').length, 1);
  } else if (mode === "recover" || mode === "move focus before failure") {
    assert.ok(host.querySelector("#run-options"));
    assert.equal(document.activeElement === region, true);
    picker.focus();
    await act(async () => dropKeptResults(delayed));
    assert.equal(reads.length, 0, "a passive refresh started");
    await act(async () => refresh.resolve(FIXTURE_EXPLORER_WIRE));
    assert.equal(document.activeElement === picker, true);
  } else {
    assert.equal(document.activeElement === (mode === "move focus" ? picker : outside), true);
    if (mode === "leave view") assert.equal(host.childElementCount, 0);
  }
});

it.each(["success", "repeated refusal", "moved focus", "retry during refresh"] as const)("keeps Explorer Retry mounted during an isolated reset: %s", async outcome => {
  const initial = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const refreshed = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const reads = [initial, refreshed];
  const workflowExplorer = vi.fn(() => reads.shift()!.promise);
  const resetting = { workflowExplorer } as never;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: resetting }))));
  await act(async () => initial.reject(new Error("synthetic initial failure")));
  const retry = [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
  const alert = host.querySelector('[role="alert"]');
  const definition = host.querySelector('[aria-label="Workflow definition"]');
  const picker = host.querySelector<HTMLElement>('[aria-label="Explorer workflow"]');
  assert.ok(retry && alert && definition && picker);
  retry.focus();
  await act(async () => dropKeptResults(resetting));
  assert.equal(reads.length, 0);
  assert.equal(document.activeElement === retry, true);
  assert.equal(host.querySelector('[role="alert"]') === alert, true);
  if (outcome === "retry during refresh") {
    await click(retry);
    assert.equal(retry.isConnected, false);
    assert.ok(host.querySelector('[aria-label="Loading workflow definition"]'));
    assert.equal(document.activeElement === definition, true);
    await act(async () => refreshed.reject(new Error("synthetic joined refusal")));
    assert.equal(host.querySelectorAll('[role="alert"]').length, 1);
    const returned = [...host.querySelectorAll("button")].find(button => button.textContent === "Retry");
    assert.ok(returned);
    assert.equal(document.activeElement === returned, true);
    assert.equal(workflowExplorer.mock.calls.length, 2);
    return;
  }
  if (outcome === "repeated refusal") {
    await act(async () => refreshed.reject(new Error("synthetic reset failure")));
    assert.equal(document.activeElement === retry, true);
    assert.equal(host.querySelector('[role="alert"]') === alert, true);
  } else {
    if (outcome === "moved focus") picker.focus();
    await act(async () => refreshed.resolve(FIXTURE_EXPLORER_WIRE));
    assert.ok(host.querySelector("#run-options"));
    assert.equal(retry.isConnected, false);
    assert.equal(document.activeElement === (outcome === "success" ? definition : picker), true);
  }
});

it.each(["success", "failure"] as const)("keeps Explorer run options and their choices through an isolated reset: %s", async outcome => {
  const refresh = Promise.withResolvers<typeof FIXTURE_EXPLORER_WIRE>();
  const reads = [Promise.resolve(FIXTURE_EXPLORER_WIRE), refresh.promise];
  const resetting = { workflowExplorer: () => reads.shift()! } as never;
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(WorkflowExplorer, { catalog, client: resetting, startingWorkflow: "person-lookup" }))));
  const selector = '[aria-labelledby="option-crmCheck"]';
  const option = host.querySelector<HTMLElement>(selector);
  assert.ok(option);
  const choice = option.getAttribute("data-value") === "false" ? "true" : "false";
  await choose(selector, choice);
  option.focus();
  await act(async () => dropKeptResults(resetting));
  assert.equal(reads.length, 0);
  assert.equal(host.querySelector(selector) === option, true);
  assert.equal(option.getAttribute("data-value"), choice);
  assert.equal(document.activeElement === option, true);
  await act(async () => {
    if (outcome === "failure") refresh.reject(new Error("synthetic definition refresh failure"));
    else refresh.resolve(FIXTURE_EXPLORER_WIRE);
  });
  assert.equal(host.querySelector(selector) === option, true);
  assert.equal(option.getAttribute("data-value"), choice);
  assert.equal(document.activeElement === option, true);
  if (outcome === "failure") assert.match(host.textContent ?? "", /Workflow definition unavailable/);
});
