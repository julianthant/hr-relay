// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import type { SessionsViewState } from "../../../src/dashboard/surfaces/sessions/sessions-view-model.js";
import type { SessionsHarness } from "../../../src/dashboard/surfaces/sessions/use-sessions.js";
import { createFixtureSessionPort, sessionsSample } from "../../support/fixtures/dashboard/sessions-sample.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
Element.prototype.scrollIntoView = () => {};

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

function lookupWorkers(): SessionsViewState {
  const sample = sessionsSample("active");
  assert.ok(sample.state === "ready");
  return { state: "ready", workers: sample.workers.filter(worker => worker.workflowId === "person-lookup") };
}

const sessionsHarness: SessionsHarness = catalog => ({ initial: lookupWorkers(), port: createFixtureSessionPort(lookupWorkers(), catalog) });
const composition: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), sessionsHarness });

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

async function mountApp(sessions: boolean) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client = { ...transport,
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
      return { select() {}, close() {} };
    } };
  const view = encodeURIComponent(JSON.stringify({ sessions }));
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}&view=${view}`);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(createElement(DashboardClientProvider, { client,
      children: createElement(DashboardApp, { workflowComposition: composition }) }));
    await settle();
  });
  return host;
}

const modal = () => document.querySelector('[role="dialog"][data-state="open"]');

async function openModal(host: HTMLElement, trigger: string) {
  const button = host.querySelector<HTMLButtonElement>(trigger);
  assert.ok(button);
  assert.equal(button.disabled, false);
  await act(async () => {
    button.click();
    await settle();
  });
}

async function closeModal() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
  });
}

it.each([
  { name: "Notifications", trigger: 'button[aria-label^="Notifications,"]', sessions: "closed" },
  { name: "Notifications", trigger: 'button[aria-label^="Notifications,"]', sessions: "open" },
  { name: "Add workers", trigger: 'button[aria-label="Add workers"]', sessions: "closed" },
  { name: "Add workers", trigger: 'button[aria-label="Add workers"]', sessions: "open" },
  { name: "Search", trigger: 'button[aria-label="Search"]', sessions: "closed" },
  { name: "Search", trigger: 'button[aria-label="Search"]', sessions: "open" },
])("hides the page behind $name with Sessions $sessions and keeps its announcement regions", async ({ trigger, sessions }) => {
  const host = await mountApp(sessions === "open");
  const main = host.querySelector("main");
  assert.ok(main);
  const liveRegions = () => [...main.querySelectorAll('section[aria-label="Session Panel"] [aria-live="polite"]')];
  const original = liveRegions();
  const cards = main.querySelectorAll('section[aria-label="Session Panel"] article').length;
  assert.equal(cards, sessions === "open" ? 2 : 0);
  assert.equal(original.length, cards + 1);
  const checkRegions = () => {
    const current = liveRegions();
    assert.equal(current.length, original.length);
    assert.ok(current.every((region, index) => region === original[index]));
  };
  assert.equal(main.hasAttribute("aria-hidden"), false);
  for (const visit of ["first", "second"]) {
    await openModal(host, trigger);
    const dialog = modal();
    assert.ok(dialog, visit);
    assert.equal(main.getAttribute("aria-hidden"), "true", visit);
    assert.ok(dialog.closest('[aria-hidden="true"], [inert]') === null, visit);
    checkRegions();
    await closeModal();
    assert.ok(modal() === null, visit);
    assert.ok(main.closest('[aria-hidden="true"], [inert]') === null, visit);
    checkRegions();
  }
}, 15_000);
