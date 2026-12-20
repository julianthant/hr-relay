// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import type { DashboardEnvironment } from "../../../src/models/dashboard/environment.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createFixtureBff } from "../../support/helpers/dashboard/served-fixtures/fixture-bff.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";

const mounted = createDashboardAppMount();
const INSTALLED = { kind: "installed", profile: "development" } as const;
afterEach(mounted.dispose);

async function openSettings(environment: () => Promise<DashboardEnvironment>) {
  const { app } = createFixtureBff();
  const effects: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST" || init?.method === "DELETE" || init?.method === "PATCH") {
      effects.push(new URL(url).pathname);
      return Response.json({ code: "FIXTURE_UNAVAILABLE" }, { status: 503 });
    }
    return app.request(url, init);
  } });
  const sampleClient = { ...client, environment, subscribeDay(input: Parameters<typeof client.subscribeDay>[0]) {
    input.onDay(FIXTURE_DAY_WIRE);
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", "?settings=general");
  await mounted.mountSurface(sampleClient, createElement(EnvironmentLabel, null, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION })));
  await loadLazyPages();
  await vi.waitFor(() => assert.ok(document.querySelector('[data-settings-path="preferences.preventSleepWhileRunning"]')));
  return effects;
}

function settingsContent(): HTMLElement {
  const content = document.querySelector<HTMLElement>("#dashboard-settings-content");
  assert.ok(content);
  return content;
}

function control(selector: string): HTMLElement {
  const node = settingsContent().querySelector<HTMLElement>(selector);
  assert.ok(node, selector);
  return node;
}

function button(label: string): HTMLButtonElement {
  const found = [...settingsContent().querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
  assert.ok(found, label);
  return found;
}

async function activate(node: HTMLElement) {
  await act(async () => {
    node.focus();
    node.click();
  });
}

async function openAccount() {
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
  assert.ok(search);
  await act(async () => {
    search.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Account");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await vi.waitFor(() => assert.ok(settingsContent().querySelector('[aria-label="Edit name"]')));
}

it("keeps General and Account controls read-only from keyboard navigation in a sample", async () => {
  const effects = await openSettings(async () => ({ ...INSTALLED, scenario: "everyday" }));
  assert.match(settingsContent().textContent ?? "", /Sample dashboard is read-only/u);
  const machine = control('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(machine.matches(":disabled"));
  const path = control('[data-settings-path="paths.downloadsDir"] button');
  assert.ok(path.matches(":disabled"));
  assert.ok(button("Connect").disabled);
  await activate(machine);
  await activate(path);
  await activate(button("Connect"));
  await openAccount();
  assert.match(settingsContent().textContent ?? "", /Sample dashboard is read-only/u);
  for (const label of ["Edit name", "Edit initials", "Edit username", "Change Relay password", "Edit timekeeper name", "Edit timekeeper initials", "Edit UCPath username", "Edit UCPath password", "Delete"]) {
    const action = button(label);
    assert.ok(action.disabled, label);
    await activate(action);
  }
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.querySelector('input[type="password"]'), null);
  assert.deepEqual(effects, []);
});

it("leaves settings locked until environment recovery admits installed actions", async () => {
  const pending = Promise.withResolvers<DashboardEnvironment>();
  let reads = 0;
  const effects = await openSettings(() => ++reads === 1 ? pending.promise : Promise.resolve(INSTALLED));
  const machine = () => control('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(machine().matches(":disabled"));
  assert.ok(button("Connect").disabled);
  await act(async () => pending.reject(new DashboardClientError({ kind: "network", message: "Synthetic environment failure" })));
  const notice = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Couldn't read which environment is open."));
  assert.ok(notice);
  assert.ok(machine().matches(":disabled"));
  const retry = notice.querySelector<HTMLButtonElement>("button");
  assert.ok(retry);
  await activate(retry);
  await vi.waitFor(() => assert.ok(!machine().matches(":disabled")));
  assert.equal(button("Connect").disabled, false);
  await openAccount();
  assert.equal(button("Edit name").disabled, false);
  await activate(button("Edit name"));
  assert.ok(document.querySelector('[role="dialog"]'));
  assert.deepEqual(effects, []);
});
