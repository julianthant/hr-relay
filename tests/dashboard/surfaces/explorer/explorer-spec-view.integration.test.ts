// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { resolveExplorer, visible } from "../../../../src/dashboard/surfaces/explorer/explorer-spec.js";
import { ExplorerPage, ExplorerSpecView } from "../../../../src/dashboard/surfaces/explorer/explorer-spec-view.js";
import { ExplorerReviewSpecSchema } from "../../../../src/models/dashboard/explorer-review-spec.js";
import { FIXTURE_EXPLORER_WIRE } from "../../../support/helpers/dashboard/mock-world/fixture-explorer.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
class ResizeObserverStub { observe() {} disconnect() {} unobserve() {} }
Reflect.set(globalThis, "ResizeObserver", ResizeObserverStub);
let root: Root | undefined;
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); });

const spec = FIXTURE_EXPLORER_WIRE.workflows.find(workflow => workflow.id === "person-lookup")!.reviewSpec;
async function mount(reviewSpec = spec, workflow = { id: "person-lookup", title: "Person Lookup" }) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root?.render(createElement(TooltipProvider, null, createElement(ExplorerPage, {
    workflowId: workflow.id, workflows: [workflow], onWorkflow: () => undefined,
    children: createElement(ExplorerSpecView, { spec: reviewSpec, onWorkflow: () => undefined }),
  }))));
  return host;
}
const click = async (node: Element | null) => { assert.ok(node instanceof HTMLElement); await act(async () => { node.focus(); node.click(); }); };
const titles = (host: HTMLElement) => [...host.querySelectorAll("h3")].map(title => title.textContent);
async function choose(host: HTMLElement, trigger: string, value: string) {
  await click(host.querySelector(trigger));
  await click(document.querySelector(`[role="option"][data-value="${value}"]`));
}

it("shows the served spec: heading, run options, no explaining sentence, the sessions step and numbered steps", async () => {
  const host = await mount();
  assert.equal(host.querySelector(".ds-page-heading-copy")?.textContent, "Explorer");
  assert.ok(host.querySelector('[aria-label="Explorer workflow"]'));
  assert.ok(host.querySelector("#run-options"));
  const { steps, values } = resolveExplorer(spec, {}, {});
  const notes = steps.flatMap(step => [...visible(step.description, values), ...visible(step.checks, values)].map(line => line.text));
  for (const sentence of [spec.unlistedFailure, ...notes]) assert.equal(host.textContent?.includes(sentence), false, sentence);
  assert.ok(host.querySelector(`button[aria-label="About ${steps[0].title}"]`));
  assert.equal(titles(host)[0], "Open browser sessions");
  assert.deepEqual(titles(host).slice(1), resolveExplorer(spec, {}, {}).steps.map(step => step.title));
  assert.match(host.textContent ?? "", /Open browser sessions.*UCPath.*CRM/su);
  assert.deepEqual([...host.querySelectorAll("time")].map(time => time.textContent), titles(host).map((_, index) => String(index + 1)));
  assert.doesNotMatch(host.textContent ?? "", /Anything else/u);
});

it("names the Run options group for screen readers without a visible title", async () => {
  const host = await mount();
  const group = host.querySelector('section[aria-labelledby="run-options"]');
  const title = group?.querySelector("h2#run-options");
  assert.equal(title?.textContent, "Run options");
  assert.equal(title?.className, "sr-only");
  assert.equal(group?.querySelectorAll('[id^="option-"]').length, resolveExplorer(spec, {}, {}).options.length);
});

it("shows browser sessions as Step 1 only when the chosen run signs in", async () => {
  const signIn = [{ signIn: ["true"] }];
  const host = await mount(ExplorerReviewSpecSchema.parse({
    unlistedFailure: spec.unlistedFailure,
    options: [{
      id: "signIn", label: "Sign in", initial: "true",
      choices: [{ value: "true", label: "Sign in" }, { value: "false", label: "Skip sign-in" }],
    }],
    sessions: [{ system: "ucpath", when: signIn }, { system: "crm", when: signIn }],
    steps: [{ id: "review", title: "Review results", description: [], checks: [], blocks: [] }],
    sources: {},
  }));
  const timeline = host.querySelector('ol[aria-label="Workflow steps"]');
  assert.ok(timeline instanceof HTMLOListElement);
  const steps = () => [...timeline.children].map(step => ({
    title: step.querySelector("h3")?.textContent,
    numbers: [...step.querySelectorAll("time")].map(time => time.textContent),
  }));
  assert.deepEqual(steps(), [
    { title: "Open browser sessions", numbers: ["1"] },
    { title: "Review results", numbers: ["2"] },
  ]);
  const sessionsStep = timeline.firstElementChild;
  assert.ok(sessionsStep);
  assert.deepEqual([...sessionsStep.querySelectorAll("span")].map(system => system.textContent), ["UCPath", "CRM"]);

  await choose(host, '[aria-labelledby="option-signIn"]', "false");
  assert.deepEqual(steps(), [{ title: "Review results", numbers: ["1"] }]);
});

it("tells a step toggle from a run option of the same label and words its values for staff", async () => {
  const host = await mount();
  const toggle = resolveExplorer(spec, {}, {}).options.find(option => option.id.startsWith("skip-"))!;
  const labels = [...host.querySelectorAll('[id^="option-"]')].map(node => node.textContent);
  assert.ok(labels.includes(`Step: ${toggle.label}`));
  assert.equal(new Set(labels).size, labels.length, "no two options share a label");
  assert.match(host.querySelector(`[aria-labelledby="option-${toggle.id}"]`)?.textContent ?? "", /^Included/u);
  assert.equal(host.querySelector("svg.lucide-lock-keyhole") === null, true);
});

it("changes and renumbers the steps when a run option changes", async () => {
  const host = await mount();
  const before = titles(host);
  await choose(host, '[aria-labelledby="option-crmCheck"]', "false");
  const after = titles(host);
  assert.deepEqual(after.slice(1), resolveExplorer(spec, { crmCheck: "false" }, {}).steps.map(step => step.title));
  assert.ok(after.length < before.length);
  assert.deepEqual(before.filter(title => !after.includes(title)), ["Cross-check identity", "Read CRM dates"]);
  assert.equal(after.length, before.length - 2);
  assert.deepEqual([...host.querySelectorAll("time")].map(time => time.textContent), after.map((_, index) => String(index + 1)));
  await choose(host, '[aria-labelledby="option-crmCheck"]', "true");
  assert.deepEqual(titles(host), before);
});

it("hides the later steps and states the stop once when an outcome stops the run", async () => {
  const host = await mount();
  const before = titles(host).length;
  const stop = spec.steps.flatMap(step => step.blocks).find(block => block.kind === "decision" && block.id === "search-result");
  assert.ok(stop?.kind === "decision");
  const failing = stop.outcomes.find(outcome => outcome.stops)!;
  await choose(host, '[aria-label="Search result"]', failing.value);
  assert.ok(titles(host).length < before);
  assert.equal((host.textContent ?? "").split(failing.then).length - 1, 1);
});

it("describes a decision with what happens next, also after another choice", async () => {
  const host = await mount();
  const decision = spec.steps.flatMap(step => step.blocks).find(block => block.kind === "decision" && block.id === "search-result");
  assert.ok(decision?.kind === "decision");
  const described = () => host.querySelector('[aria-label="Search result"]')?.getAttribute("aria-description");
  const failing = decision.outcomes.find(outcome => outcome.stops)!;
  assert.equal(described(), decision.outcomes[0].then);
  assert.notEqual(failing.then, decision.outcomes[0].then);
  await choose(host, '[aria-label="Search result"]', failing.value);
  assert.equal(described(), failing.then);
});

it("opens a fill value's source and returns focus to its arrow when Escape closes it", async () => {
  const host = await mount();
  const arrow = host.querySelector('button[aria-label^="Show source for"]');
  assert.ok(arrow instanceof HTMLButtonElement);
  await click(arrow);
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const close = dialog.querySelector('button[aria-label="Close field source"]');
  assert.equal(document.activeElement === close, true);
  await act(async () => { close?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  assert.equal(document.activeElement === arrow, true);
});

it("colours only the cell that warns in an example table", async () => {
  const onboarding = FIXTURE_EXPLORER_WIRE.workflows.find(workflow => workflow.id === "onboarding");
  assert.ok(onboarding);
  const host = await mount(onboarding.reviewSpec, { id: "onboarding", title: "Onboarding" });
  const tableSelector = '[role="radiogroup"][aria-label="UCPath matches"]';
  const dryRun = '[aria-labelledby="option-dry-run"]';
  assert.equal(host.querySelector(dryRun)?.getAttribute("data-value"), "false");
  assert.match(host.textContent ?? "", /Live new hires cannot be verified/u);
  assert.deepEqual(titles(host), []);
  await choose(host, dryRun, "true");
  assert.equal(titles(host)[0], "Open browser sessions");
  assert.equal(host.querySelector(tableSelector) === null, true);
  const lookup = () => [...host.querySelectorAll("button")].find(button => button.textContent === "I-9 Lookup");
  assert.ok(lookup());
  await choose(host, '[aria-label="UCPath identity"]', "existing-person");
  assert.equal(lookup() === undefined, true);
  assert.equal(host.querySelector('[aria-label="Approve the hire path"]')?.getAttribute("data-value"), "existing-person");
  const table = host.querySelector(tableSelector);
  assert.ok(table);
  assert.deepEqual([...table.querySelectorAll('td[data-tone="attention"]')].map(cell => cell.textContent), ["Name needs your confirmation"]);
});
