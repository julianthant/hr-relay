// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { AssistantHistoryOperationSchema } from "../../../src/models/dashboard/assistant.js";
import { assistantOpen } from "../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import type { DashboardEnvironment } from "../../../src/models/dashboard/environment.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createFixtureBff } from "../../support/helpers/dashboard/served-fixtures/fixture-bff.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";

const mounted = createDashboardAppMount();
const INSTALLED = { kind: "installed", profile: "development" } as const;
afterEach(async () => {
  await mounted.dispose();
  assistantOpen.set(false);
  vi.restoreAllMocks();
});

function installedHistoryCreate(path: string, init: RequestInit | undefined, installed: boolean, recorded: string[]): boolean {
  if (!installed || path !== "/api/v1/assistant/history" || init?.method !== "POST" || typeof init.body !== "string") return false;
  const history = AssistantHistoryOperationSchema.parse(JSON.parse(init.body));
  recorded.push(history.operation);
  return history.operation === "create";
}

async function openSettings(environment: () => Promise<DashboardEnvironment>) {
  const { app } = createFixtureBff();
  const effects: string[] = [];
  const bootHistory: string[] = [];
  const profileChanges: unknown[] = [];
  const installedHistory: string[] = [];
  let installed = false;
  let booting = true;
  let allowInstalledEdit = false;
  const popup = vi.spyOn(window, "open").mockImplementation(() => null);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (booting && path === "/api/v1/assistant/history" && init?.method === "POST") {
      bootHistory.push(path);
      return app.request(url, init);
    }
    const mutation = ["POST", "DELETE", "PATCH", "PUT"].includes(init?.method ?? "GET");
    if (mutation || /secret|password|credentials|path-picker|sign-in/u.test(path)) {
      effects.push(path);
      if (installedHistoryCreate(path, init, installed, installedHistory)) return app.request(url, init);
      if (allowInstalledEdit && path === "/api/v1/profile/account/details" && typeof init?.body === "string") {
        profileChanges.push(JSON.parse(init.body));
        return Response.json({ state: "changed", account: { name: "Synthetic Edited", initials: "SE", timekeeper: "Synthetic Edited", timekeeperInitials: "ST" } });
      }
      return Response.json({ code: "FIXTURE_UNAVAILABLE" }, { status: 503 });
    }
    return app.request(url, init);
  } });
  const sampleClient = { ...client, async environment() {
    const view = await environment();
    installed = view.kind === "installed" && !("scenario" in view);
    return view;
  }, subscribeDay(input: Parameters<typeof client.subscribeDay>[0]) {
    input.onDay(FIXTURE_DAY_WIRE);
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", "?settings=general");
  await mounted.mountSurface(sampleClient, createElement(EnvironmentLabel, null, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION })));
  await loadLazyPages();
  await vi.waitFor(() => assert.ok(document.querySelector('[data-settings-path="preferences.preventSleepWhileRunning"]')));
  assert.deepEqual(effects, [], "boot made no Settings or credential request");
  assert.deepEqual(bootHistory, [], "no Assistant history write precedes the installed environment");
  booting = false;
  return { effects, popup, profileChanges, installedHistory, permitInstalledEdit: () => { allowInstalledEdit = true; } };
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

async function openSection(section = "Account", target = '[aria-label="Edit timekeeper name"]') {
  const search = document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
  assert.ok(search);
  await act(async () => {
    search.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, section);
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await vi.waitFor(() => assert.ok(settingsContent().querySelector(target)));
}

function assertReadOnlyTag(title: string): void {
  const tags = settingsContent().querySelectorAll<HTMLElement>('[aria-label="Read-only"]');
  assert.equal(tags.length, 1, "each page shows one tag");
  const [tag] = tags;
  assert.equal(tag?.textContent, "Read-only");
  assert.equal(tag?.tabIndex, 0, "the tooltip opens from the keyboard");
  assert.equal(tag?.previousElementSibling?.textContent, title, "the tag is beside the page title");
  assert.doesNotMatch(settingsContent().textContent ?? "", /Sample dashboard is read-only/u);
}

function assertAccessNotice(shown: boolean): void {
  const content = settingsContent();
  const reason = content.getAttribute("aria-describedby");
  assert.equal(reason, shown ? "dashboard-environment-notice" : null);
  if (reason !== null) assert.match(document.getElementById(reason)?.textContent ?? "", /Dashboard environment is unavailable\./u);
  const count = (node: Element | null) => node?.textContent?.match(/Dashboard environment is unavailable\./gu)?.length ?? 0;
  assert.equal(count(document.body) - count(document.querySelector("#hub-shell-assistant")), shown ? 1 : 0);
  assert.equal(content.querySelectorAll('[aria-label="Read-only"]').length, 0, "only a sample shows the tag");
}

it("keeps General and Account controls read-only from keyboard navigation in a sample", async () => {
  const { effects, popup } = await openSettings(async () => ({ ...INSTALLED, scenario: "everyday" }));
  assertReadOnlyTag("General");
  const fullAccess = control('[data-settings-path="assistant.fullAccess"] input');
  assert.ok(fullAccess.matches(":disabled"));
  assert.match(fullAccess.closest(".ds-switch-row")?.textContent ?? "", /Full access/u);
  const machine = control('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(machine.matches(":disabled"));
  const path = control('[data-settings-path="paths.downloadsDir"] button');
  assert.ok(path.matches(":disabled"));
  assert.ok(button("Connect").disabled);
  await activate(machine);
  await activate(path);
  await activate(button("Connect"));
  await openSection();
  assertReadOnlyTag("Account");
  for (const removed of ["Edit name", "Edit initials", "Edit username", "Change Relay password"]) {
    assert.equal(settingsContent().querySelector(`[aria-label="${removed}"]`) === null, true);
  }
  for (const label of ["Edit timekeeper name", "Edit timekeeper initials", "Edit UCSD username", "Edit UCSD password", "Set up again", "Rename Smoke security key", "Remove Smoke security key", "Erase Relay data"]) {
    const action = button(label);
    assert.ok(action.disabled, label);
    await activate(action);
  }
  assert.ok(document.querySelector('[role="dialog"]') === null, "no account action dialog opens");
  assert.ok(document.querySelector('input[type="password"]') === null, "no password input opens");
  assert.deepEqual(effects, []);
  assert.equal(popup.mock.calls.length, 0);
});

it("leaves settings locked until environment recovery admits installed actions", async () => {
  const pending = Promise.withResolvers<DashboardEnvironment>();
  let reads = 0;
  const { effects, popup, profileChanges, installedHistory, permitInstalledEdit } = await openSettings(() => ++reads === 1 ? pending.promise : Promise.resolve(INSTALLED));
  const machine = () => control('[data-settings-path="preferences.preventSleepWhileRunning"] input');
  assert.ok(machine().matches(":disabled"));
  assert.ok(button("Connect").disabled);
  assertAccessNotice(false);
  assert.doesNotMatch(settingsContent().textContent ?? "", /unavailable/iu);
  await openSection();
  assertAccessNotice(false);
  assert.ok(button("Edit timekeeper name").disabled);
  assert.ok(button("Edit UCSD password").disabled);
  await activate(button("Edit UCSD password"));
  await act(async () => pending.reject(new DashboardClientError({ kind: "network", message: "Synthetic environment failure" })));
  const notice = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Dashboard environment is unavailable."));
  assert.ok(notice);
  assertAccessNotice(true);
  assert.ok(button("Edit timekeeper name").disabled);
  assert.ok(button("Erase Relay data").disabled);
  assert.ok(document.querySelector('[role="dialog"]') === null, "no account action dialog opens");
  assert.deepEqual(effects, []);
  assert.equal(popup.mock.calls.length, 0);
  const retry = notice.querySelector<HTMLButtonElement>("button");
  assert.ok(retry);
  await activate(retry);
  await vi.waitFor(() => assert.ok(!button("Edit timekeeper name").disabled));
  assertAccessNotice(false);
  await vi.waitFor(() => assert.deepEqual(installedHistory, ["create"]));
  assert.deepEqual(effects, ["/api/v1/assistant/history"]);
  await openSection("General", '[data-settings-path="preferences.preventSleepWhileRunning"]');
  assert.ok(!machine().matches(":disabled"));
  assert.equal(button("Connect").disabled, false);
  await openSection();
  assert.equal(button("Edit timekeeper name").disabled, false);
  await activate(button("Edit timekeeper name"));
  const dialog = document.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const input = dialog.querySelector<HTMLInputElement>('input[aria-label="Timekeeper name"]');
  assert.ok(input);
  permitInstalledEdit();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Synthetic Edited");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = [...dialog.querySelectorAll("button")].find(item => item.textContent === "Save");
  assert.ok(save);
  await activate(save);
  await vi.waitFor(() => assert.match(settingsContent().textContent ?? "", /Synthetic Edited/u));
  assert.deepEqual(effects, ["/api/v1/assistant/history", "/api/v1/profile/account/details"]);
  assert.deepEqual(installedHistory, ["create"]);
  assert.deepEqual(profileChanges, [{ timekeeperName: "Synthetic Edited" }]);
});

it("closes an outstanding Settings read opened from Assistant and loads a fresh response on reopen", async () => {
  const { app } = createFixtureBff();
  const late = Promise.withResolvers<Response>();
  const reads: AbortSignal[] = [];
  const settingsReports: unknown[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", surface: () => "settings", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    assert.notEqual(path, "/api/v1/settings/chatgpt-account/sign-in");
    if (path === "/api/v1/debug/errors") {
      assert.ok(typeof init?.body === "string");
      const report: unknown = JSON.parse(init.body);
      if (typeof report === "object" && report !== null && "route" in report
        && (report.route === "/api/v1/settings" || report.route === "client:editableSettings")) settingsReports.push(report);
      return Response.json({ state: "recorded" });
    }
    if (path === "/api/v1/settings/editable") {
      assert.ok(init?.signal);
      reads.push(init.signal);
      if (reads.length === 1) return late.promise;
    }
    return app.request(url, init);
  } });
  await mounted.mountSurface({ ...client, environment: async () => INSTALLED, subscribeDay(input) {
    input.onDay(FIXTURE_DAY_WIRE);
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  } }, createElement(EnvironmentLabel, null, createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION })));
  await loadLazyPages();
  await activate(await vi.waitFor(() => {
    const launcher = document.querySelector<HTMLElement>("[data-assistant-launcher]");
    assert.ok(launcher);
    return launcher;
  }));
  const openFromAssistant = () => vi.waitFor(() => {
    const action = [...document.querySelectorAll<HTMLButtonElement>("#hub-shell-assistant:not([hidden]) button")]
      .find(node => node.textContent?.trim() === "Sign in");
    assert.ok(action);
    return action;
  });
  await activate(await openFromAssistant());
  await vi.waitFor(() => assert.equal(reads.length, 1));
  const close = document.querySelector<HTMLElement>('[aria-label="Close settings"]');
  assert.ok(close);
  await activate(close);
  assert.equal(document.querySelector("#dashboard-settings-content") === null, true);
  assert.equal(reads[0]?.aborted, true);
  await activate(await openFromAssistant());
  const account = '[data-settings-path="chatgpt.account"]';
  const preference = '[data-settings-path="preferences.preventSleepWhileRunning"] input';
  await vi.waitFor(() => {
    assert.equal(reads.length, 2);
    assert.ok(settingsContent().querySelector(account));
    assert.ok(settingsContent().querySelector(preference));
  });
  await act(async () => late.resolve(Response.json({ state: "PRIVATE_LATE_RESPONSE" })));
  assert.ok(settingsContent().querySelector(account));
  assert.ok(settingsContent().querySelector(preference));
  assert.equal(reads.length, 2);
  assert.equal(reads[1]?.aborted, false);
  assert.deepEqual(settingsReports, []);
});
