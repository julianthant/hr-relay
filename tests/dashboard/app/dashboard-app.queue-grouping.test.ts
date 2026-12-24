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

const headings = () => [...document.querySelectorAll<HTMLElement>("[data-queue-band]")].map(node => node.dataset.queueBand ?? "");
const optionsButton = () => document.querySelector<HTMLElement>('.queue-header button[aria-label^="Options"]');
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith(text));

it("opens the Queue with the grouping remembered in the address", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    queueMicrotask(() => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}&view=${encodeURIComponent(JSON.stringify({ queueGroup: "started-by" }))}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  await vi.waitFor(() => assert(headings().some(key => key.startsWith("value:"))));
  assert(headings().every(key => key === "attention" || key.startsWith("value:")));

  await act(async () => { optionsButton()?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  assert.equal(menuItem("Group by")?.querySelector(".queue-options-value")?.textContent, "Started by");
});
