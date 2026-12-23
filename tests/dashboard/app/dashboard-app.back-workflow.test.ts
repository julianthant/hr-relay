// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const step = (move: () => void) => act(async () => {
  move();
  await new Promise(resolve => setTimeout(resolve, 20));
});

async function mount() {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    queueMicrotask(() => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const dashboard = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") });
  await step(() => root?.render(createElement(DashboardClientProvider, { client, children: dashboard })));
}

const title = () => document.querySelector('[aria-label="Queue header"] h2')?.textContent;

function otherWorkflow() {
  const rows = [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflows"] button')];
  const row = rows.find(button => !button.disabled && button.getAttribute("aria-label") !== title() && !button.getAttribute("aria-label")?.startsWith("Start run"));
  assert(row);
  return row;
}

it("Back returns to the workflow of the first page after another one was chosen", async () => {
  await mount();
  await vi.waitFor(() => assert(title()));
  const first = title();
  const other = otherWorkflow();
  const name = other.getAttribute("aria-label");
  await step(() => other.click());
  assert.equal(title(), name);
  await step(() => window.history.back());
  assert.equal(title(), first);
  await step(() => window.history.forward());
  assert.equal(title(), name);
});
