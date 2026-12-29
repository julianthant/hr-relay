// @vitest-environment jsdom
import { WorkflowBootstrapPrimitiveSchema } from "../../../src/models/dashboard/bootstrap.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { launchWorkflows } from "../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../src/dashboard/surfaces/shell/shell-model.js";
import { FIXTURE_EXPLORER_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-explorer.js";
import { MOCK_WORKFLOW_COMPOSITION as MOCK_WORKFLOW_COMPOSITION_m1, servedFixtureSources } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { workflowComposition as servedWorkflowComposition } from "../../../src/dashboard/app/workflow-sources.js";
import { vi } from "vitest";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";
import assert_m1 from "node:assert/strict";
import { act as act_m1,createElement as createElement_m1 } from "react";
import { createRoot as createRoot_m1,type Root as Root_m1 } from "react-dom/client";
import { afterEach as afterEach_m1,describe as describe_m1,it as it_m1 } from "vitest";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { IDLE_REFRESH_MS } from "../../../src/dashboard/surfaces/sessions/session-idle-model.js";
import { uuidOf, FIXTURE_NOW } from "../../support/fixtures/dashboard/fixture-identity.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { DashboardApp as DashboardApp_m1 } from "../../../src/dashboard/app/dashboard-app.js";
import { parseRoute as parseRoute_m1 } from "../../../src/dashboard/app/navigation/url-state.js";
import { createDashboardClient as createDashboardClient_m1,type DashboardClient as DashboardClient_m1 } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider as DashboardClientProvider_m1 } from "../../../src/dashboard/state/client-context.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { LocalDateSchema as LocalDateSchema_m1 } from "../../../src/rules/identity/ids.js";
import { FIXTURE_BOOTSTRAP as FIXTURE_BOOTSTRAP_m1 } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_DAY_WIRE as FIXTURE_DAY_WIRE_m1,FIXTURE_IDS as FIXTURE_IDS_m1 } from "../../support/fixtures/dashboard/fixture-queue.js";
import { serveNotificationList, serveReadyNotificationStatus, streamingRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { createFixtureBff as createFixtureBff_m1 } from "../../support/helpers/dashboard/served-fixtures/fixture-bff.js";
import { queueParentFixture } from "../../support/helpers/dashboard/queue-parent-fixture.js";
import { FIXTURE_RUN_DETAILS } from "../../support/fixtures/dashboard/fixture-detail.js";

{


Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root_m1 | undefined;
const _afterEachFixture0 = async () => {
  await act_m1(async () => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  localStorage.clear();
  shellPreferences = createPersonPreferences("preview");
  window.history.replaceState(null, "", "/");
};
async function settle() { await act_m1(async () => { await new Promise(resolve => setTimeout(resolve, 35)); }); }
function button(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === name || node.textContent?.trim() === name);
  assert_m1.ok(found, `button ${name}`);
  return found;
}
function workflowButton(name: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>('nav[aria-label="Workflows"] button')]
    .find(node => node.getAttribute("aria-label")?.startsWith(name));
  assert_m1.ok(found, `workflow ${name}`);
  return found;
}
async function click(node: HTMLElement) { await act_m1(async () => node.click()); await settle(); }
let shellPreferences = createPersonPreferences("preview");
async function mount(search: string, overrides: Partial<DashboardClient_m1> = {}, workflowComposition = MOCK_WORKFLOW_COMPOSITION_m1, environment?: "sample" | "installed") {
  window.history.replaceState(null, "", `/${search}`);
  const { app } = createFixtureBff_m1();
  const days: DashboardClient_m1 = {
    ...createDashboardClient_m1({baseUrl:"http://fixture",fetchImpl: async (url, init) => app.request(String(url), init)}),
    subscribeDay(input) { input.onDay(FIXTURE_DAY_WIRE_m1); input.onState({state:"live"}); return { select() {}, close() {} }; },
    ...overrides,
    ...(environment === "sample" ? { environment: async () => ({ kind: "installed" as const, profile: "development" as const, scenario: "everyday" as const }) } : {}),
  };
  const client: DashboardClient_m1 = { ...days, subscribeDay(input) {
    const day = days.subscribeDay(input), panels = streamingRunPanel(input, client);
    return { select(run) { day.select(run); panels.select(run); }, close() { day.close(); panels.close(); } };
  } };
  const host = document.createElement("div"); document.body.append(host); root = createRoot_m1(host);
  const dashboard = createElement_m1(DashboardApp_m1, { workflowComposition, ...(environment ? {} : { previewPreferences: shellPreferences }) });
  await act_m1(async () => root?.render(createElement_m1(DashboardClientProvider_m1, { client, children: environment ? createElement_m1(EnvironmentLabel, null, dashboard) : dashboard })));
  await settle();
  await loadLazyPages();
  return client;
}
async function historyMove(direction: "back" | "forward") { window.history[direction](); await settle(); await settle(); }

function observedWorkersDay() {
  return DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1, workerCards: FIXTURE_DAY_WIRE_m1.workerCards.map((card, index) =>
    card.state !== "idle" ? card : { ...card, browsers: [{ sessionId: uuidOf(9700 + index), system: "ucpath",
      openedAt: FIXTURE_NOW, observation: { state: "present", health: "authenticated", observedAt: FIXTURE_NOW, browserMode: "headed", configFingerprint: "a".repeat(64) } }] }) });
}

describe_m1("mounted shell navigation", () => {
afterEach_m1(_afterEachFixture0);

  it_m1("remembers the selected workflow across navigation and remount, then falls back if it is no longer served", async () => {
    const first = FIXTURE_BOOTSTRAP_m1.workflows[0]; assert_m1.ok(first);
    const workflows = [first, WorkflowBootstrapPrimitiveSchema.parse({ ...first, id: "separations", code: "sp", label: "Separations" })];
    const bootstrap = async () => ({ ...FIXTURE_BOOTSTRAP_m1, workflows });
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`, { bootstrap });
    await click(workflowButton("Separations"));
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-current"), "page");
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-description"), null);
    assert_m1.doesNotMatch(document.querySelector('nav[aria-label="Workflows"]')?.textContent ?? "", /active\s*│\s*all/iu);
    assert_m1.equal(shellPreferences.snapshot().value.selectedWorkflowId, "separations");
    await click(button("Settings"));
    await historyMove("back");
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-current"), "page");

    await act_m1(async () => root?.unmount()); root = undefined; document.body.innerHTML = "";
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`, { bootstrap });
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-current"), "page");

    await act_m1(async () => root?.unmount()); root = undefined; document.body.innerHTML = "";
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`);
    assert_m1.equal(workflowButton("Person Lookup").getAttribute("aria-current"), "page");
  });
  it_m1("keeps sample workflow selection local after Settings and disables worker changes", async () => {
    const first = FIXTURE_BOOTSTRAP_m1.workflows[0];
    assert_m1.ok(first);
    const workflows = [first, WorkflowBootstrapPrimitiveSchema.parse({ ...first, id: "separations", code: "sp", label: "Separations" })];
    const commands: unknown[] = [];
    const polls: string[] = [];
    const day = observedWorkersDay();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`, {
      bootstrap: async () => ({ ...FIXTURE_BOOTSTRAP_m1, workflows }),
      subscribeDay(input) {
        input.onDay(day);
        input.onState({ state: "live" });
        return { select() {}, close() {} };
      },
      workerCommandResult: async commandId => {
        polls.push(commandId);
        throw new Error("unexpected sample worker poll");
      },
      executeCommand: async request => {
        commands.push(request);
        throw new Error("unexpected sample command");
      },
    }, served => servedWorkflowComposition(servedFixtureSources(served)), "sample");
    await click(button("Settings"));
    await click(button("Back to app, Close settings"));
    await click(workflowButton("Separations"));
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-current"), "page");
    await click(button("Settings"));
    await click(button("Back to app, Close settings"));
    assert_m1.equal(workflowButton("Separations").getAttribute("aria-current"), "page");
    assert_m1.equal(button("Add workers").disabled, true);
    assert_m1.ok(document.querySelector('[aria-label="Sample dashboard is read-only."]'));
    await click(button("Sessions console"));
    const sessions = document.querySelector<HTMLElement>('[role="region"][aria-label="Sessions"]');
    assert_m1.doesNotMatch(sessions?.textContent ?? "", /Sample dashboard is read-only/u);
    assert_m1.doesNotMatch(document.querySelector('[aria-label="Queue header"]')?.textContent ?? "", /Read-only/u);
    assert_m1.ok(sessions instanceof HTMLElement);
    for (const label of ["Remove worker", "Stop", "Pause"]) {
      const control: Element | null = sessions.querySelector(`button[aria-label="${label}"]`);
      assert_m1.ok(control instanceof HTMLButtonElement, label);
      assert_m1.equal(control.disabled, true);
    }
    assert_m1.ok(sessions.querySelector('[aria-label*="UCPath. Open"]') || sessions.textContent?.includes("Open"));
    assert_m1.ok(sessions.querySelector('[aria-label^="Refreshes in"]') === null);
    await act_m1(async () => { await vi.advanceTimersByTimeAsync(IDLE_REFRESH_MS + 1000); });
    assert_m1.deepEqual(commands, []);
    assert_m1.deepEqual(polls, []);
  });
  it_m1("recovers installed worker actions after an environment read failure", async () => {
    let reads = 0;
    const day = observedWorkersDay();
    await mount(`?day=${day.day}`, {
      environment: async () => {
        if (++reads === 1) throw new DashboardClientError({ kind: "network", message: "Synthetic environment failure" });
        return { kind: "installed", profile: "development" };
      },
      subscribeDay(input) {
        input.onDay(day);
        input.onState({ state: "live" });
        return { select() {}, close() {} };
      },
    }, served => servedWorkflowComposition(servedFixtureSources(served)), "installed");
    const failure = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Dashboard environment is unavailable."));
    assert_m1.ok(failure);
    assert_m1.equal(button("Add workers").disabled, true);
    await click(button("Settings"));
    assert_m1.match(document.body.textContent ?? "", /Dashboard environment is unavailable/u);
    assert_m1.doesNotMatch(document.body.textContent ?? "", /Sign in to save appearance preferences/u);
    await click(button("Back to app, Close settings"));
    await click(button("Sessions console"));
    assert_m1.match(document.body.textContent ?? "", /Dashboard environment is unavailable/u);
    assert_m1.equal(button("Remove worker").disabled, true);
    assert_m1.equal(button("Stop").disabled, true);
    const retry = failure.querySelector<HTMLButtonElement>("button");
    assert_m1.ok(retry);
    await click(retry);
    assert_m1.equal(reads, 2);
    assert_m1.equal(button("Add workers").disabled, false);
    assert_m1.equal(button("Remove worker").disabled, false);
    assert_m1.equal(button("Stop").disabled, false);
    assert_m1.ok(document.querySelector('[aria-label^="Refreshes in"]'));
    assert_m1.ok(document.querySelector('[aria-label="Runtime profile"]'));
    assert_m1.doesNotMatch(document.body.textContent ?? "", /Dashboard environment is unavailable/u);
  });
  it_m1("refuses a linked mock workflow outside the served selection without throwing or navigating", async () => {
    const linkedDay = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1,
      queueSurfaces: FIXTURE_DAY_WIRE_m1.queueSurfaces.map(surface => surface.runId === FIXTURE_IDS_m1.queuedRun ? { ...surface,
        linkedRuns: [{ runId: "11111111-1111-4111-8111-111111111111", partitionDay: FIXTURE_DAY_WIRE_m1.day,
          workflowId: "separations", label: "Unavailable mock link", panelKind: "run", status: "queued" }] } : surface) });
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`, {
      subscribeDay(input) { input.onDay(linkedDay); input.onState({ state: "live" }); return { select() {}, close() {} }; },
    });
    const link = document.querySelector<HTMLButtonElement>(`[data-demo-row-id="${FIXTURE_IDS_m1.queuedRun}"] button[data-demo-row-link]`);
    assert_m1.ok(link);
    const before = window.location.search;
    const preference = shellPreferences.snapshot().value.selectedWorkflowId;
    await click(link);
    assert_m1.match(document.body.textContent ?? "", /Could not open the linked run/);
    assert_m1.equal(window.location.search, before);
    assert_m1.equal(shellPreferences.snapshot().value.selectedWorkflowId, preference);
    assert_m1.equal(workflowButton("Person Lookup").getAttribute("aria-current"), "page");
  });
  it_m1.each([
    ["emergency-contact-member", FIXTURE_DAY_WIRE_m1.day], ["ocr", FIXTURE_DAY_WIRE_m1.day],
    ["emergency-contact-member", "2026-08-02"], ["ocr", "2026-08-02"],
  ])("opens linked %s Logs and its existing gate review on %s without public selection", async (workflowId, targetDay) => {
    const parent = FIXTURE_DAY_WIRE_m1.queueSurfaces.find(row => row.runId === FIXTURE_IDS_m1.queuedRun);
    const original = FIXTURE_DAY_WIRE_m1.queueSurfaces.find(row => row.runId === FIXTURE_IDS_m1.openGateRun);
    assert_m1.ok(parent && original);
    assert_m1.ok(!parseWorkflows(FIXTURE_BOOTSTRAP_m1.workflows).some(flow => flow.id === workflowId));
    const child = { ...original, workflowId, panelKind: workflowId === "ocr" ? "review" : "member",
      parent: queueParentFixture(parent.runId, { workflowId: parent.workflowId, panelKind: parent.panelKind, partitionDay: FIXTURE_DAY_WIRE_m1.day, visibility: "linked" }) };
    const link = { runId: child.runId, partitionDay: targetDay, workflowId, label: "Child review", panelKind: child.panelKind, status: child.status };
    const sourceDay = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1,
      queueSurfaces: [{ ...parent, linkedRuns: [link] }, ...(targetDay === FIXTURE_DAY_WIRE_m1.day ? [child] : [])] });
    const linkedDay = DashboardDayWireSchema.parse({ ...sourceDay, day: targetDay,
      queueSurfaces: targetDay === sourceDay.day ? sourceDay.queueSurfaces : [child] });
    const target = linkedDay.queueSurfaces.find(row => row.runId === child.runId); assert_m1.ok(target);
    const reads: string[] = [];
    const detail = FIXTURE_RUN_DETAILS[child.runId]; assert_m1.ok(detail);
    await mount(`?day=${sourceDay.day}`, {
      dashboardDay: async day => { assert_m1.equal(day, targetDay); return linkedDay; },
      subscribeDay(input) { input.onDay(input.day === sourceDay.day ? sourceDay : linkedDay); input.onState({ state: "live" }); return { select() {}, close() {} }; },
      runDetail: async id => { reads.push(id);
        if (id === parent.runId) { const ownerDetail = FIXTURE_RUN_DETAILS[id]; assert_m1.ok(ownerDetail); return ownerDetail; }
        assert_m1.equal(id, child.runId);
        return { ...detail, panelKind: target.panelKind, header: { ...detail.header, workflowId: target.workflowId } }; },
    });
    const preference = shellPreferences.snapshot().value.selectedWorkflowId;
    const chip = document.querySelector<HTMLButtonElement>(`[data-demo-row-id="${parent.runId}"] button[data-demo-row-link]`); assert_m1.ok(chip);
    await click(chip);
    assert_m1.equal(parseRoute_m1(window.location.search).run, child.runId);
    assert_m1.equal(parseRoute_m1(window.location.search).day, targetDay);
    assert_m1.equal(parseRoute_m1(window.location.search).view?.preview, null);
    assert_m1.ok(reads.includes(parent.runId));
    assert_m1.ok(reads.includes(child.runId));
    assert_m1.ok(document.querySelector(`[data-demo-row-id="${child.runId}"]`));
    const logs = document.querySelector('[aria-label="Selected run logs"]'); assert_m1.ok(logs);
    assert_m1.match(logs.textContent ?? "", /Morrow, Bea/);
    assert_m1.equal([...logs.querySelectorAll("header button")].some(node => node.textContent?.trim() === "Review"), false);
    assert_m1.equal(shellPreferences.snapshot().value.selectedWorkflowId, preference);
    assert_m1.ok(!document.querySelector('nav[aria-label="Workflows"]')?.textContent?.includes("emergency-contact-member"));
  });
  it_m1("ignores a linked-run read that settles after another navigation", async () => {
    const row = FIXTURE_DAY_WIRE_m1.queueSurfaces.find(item => item.runId === FIXTURE_IDS_m1.queuedRun); assert_m1.ok(row);
    const linkedDay = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1,
      queueSurfaces: FIXTURE_DAY_WIRE_m1.queueSurfaces.map(item => item === row ? { ...item,
        linkedRuns: [{ runId: FIXTURE_IDS_m1.openGateRun, partitionDay: FIXTURE_DAY_WIRE_m1.day,
          workflowId: row.workflowId, label: "Pending review", panelKind: "run", status: "awaiting-approval" }] } : item) });
    let release: ((day: typeof linkedDay) => void) | undefined;
    await mount(`?day=${linkedDay.day}`, {
      dashboardDay: () => new Promise(resolve => { release = resolve; }),
      subscribeDay(input) { input.onDay(linkedDay); input.onState({ state: "live" }); return { select() {}, close() {} }; },
    });
    const chip = document.querySelector<HTMLButtonElement>(`[data-demo-row-id="${row.runId}"] button[data-demo-row-link]`); assert_m1.ok(chip);
    await click(chip); assert_m1.ok(release);
    await click(button("Settings"));
    const before = window.location.search;
    await act_m1(async () => release?.(linkedDay)); await settle();
    assert_m1.equal(window.location.search, before);
    assert_m1.equal(parseRoute_m1(before).settings, "");
  });
  it_m1.each(["search", "notification"])("refused %s destination preserves a dirty Settings draft without asking to discard", async surface => {
    const title = "Unavailable served destination";
    const row = FIXTURE_DAY_WIRE_m1.queueSurfaces.find(item => item.status === "done"); assert_m1.ok(row);
    const linkedDay = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1,
      queueSurfaces: FIXTURE_DAY_WIRE_m1.queueSurfaces.map(item => item === row ? { ...item, workflowId: "separations", title } : item) });
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}&settings=general`, {
      subscribeDay(input) { input.onDay(linkedDay); serveNotificationList(input.rows, [NotificationWireSchema.parse({ kind: "notification", notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), trigger: "failed", readState: "unread", state: "unread", severity: "error", title, occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "available", subject: "Canonical history", workflow: "Separations" }, sourceEvent: { state: "available", kind: "run-failed" }, link: { kind: "run", runId: row.runId } })]); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" }); return { select() {}, close() {} }; },
      notificationTarget: async () => ({ kind: "run" as const, runId: row.runId, day: linkedDay.day }),
    }, workflows => {
      const composition = MOCK_WORKFLOW_COMPOSITION_m1(workflows);
      return { ...composition, harness: { ...composition.harness, useInbox: undefined }, dataSources: { ...composition.dataSources, separations: "served" } };
    });
    await editHeadlessPreference();
    if (surface === "search") await click(button("Search"));
    else {
      const notifications = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]'); assert_m1.ok(notifications);
      await click(notifications);
    }
    const before = location.search;
    const preference = shellPreferences.snapshot().value.selectedWorkflowId;
    const target = surface === "search"
      ? [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes(title))
      : [...document.querySelectorAll<HTMLButtonElement>('.notice-main')].find(item => item.querySelector(".notice-detail")?.textContent?.startsWith("Canonical history in "));
    assert_m1.ok(target);
    await click(target);
    assert_m1.equal(document.body.textContent?.includes("Discard changes?"), false);
    if (surface === "search") assert_m1.equal(document.querySelector(".search-palette-notice")?.textContent, "This workflow is not available to select");
    else {
      const notices = target.closest('[role="dialog"]')?.querySelectorAll('.notice-status[role="status"]');
      assert_m1.deepEqual(Array.from(notices ?? [], node => node.textContent), ["Could not open this run · This workflow is not available to select"]);
    }
    assert_m1.equal(location.search, before);
    assert_m1.equal(shellPreferences.snapshot().value.selectedWorkflowId, preference);
    assert_m1.equal(jobEndDate()?.value, editedJobEndDate);
    if (surface === "notification") {
      const notifications = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]'); assert_m1.ok(notifications);
      await click(notifications);
    }
    assert_m1.equal(workflowButton("Person Lookup").getAttribute("aria-current"), "page");
  });
  it_m1("reports detail failure and never calls it an empty selection", async () => {
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}&run=missing-run`);
    assert_m1.match(document.body.textContent ?? "", /Run unavailable/);
    assert_m1.doesNotMatch(document.body.textContent ?? "", /No run open/);
  });
  it_m1("joins a deep-linked run to its served workflow even when it is not the first workflow", async () => {
    const first = FIXTURE_BOOTSTRAP_m1.workflows[0]; assert_m1.ok(first);
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}&run=${FIXTURE_IDS_m1.runningRun}`, {
      bootstrap: async () => ({...FIXTURE_BOOTSTRAP_m1,workflows:[WorkflowBootstrapPrimitiveSchema.parse({...first,id:"another-workflow",label:"Another workflow"}),first]}),
    });
    const selected = document.querySelector(`[data-demo-row-id="${FIXTURE_IDS_m1.runningRun}"]`);
    assert_m1.ok(selected, "selected run must belong to the visible queue");
  });
  it_m1("Close settings closes Settings opened from the Run dialog and keeps the dialog's route", async () => {
    await mount("?day=" + FIXTURE_DAY_WIRE_m1.day + "&start=1&settings=account&settingsFrom=run");
    assert_m1.ok(document.querySelector('nav[aria-label="Settings sections"]'));
    await click(button("Back to app, Close settings"));
    const route = parseRoute_m1(location.search);
    assert_m1.equal(route.settings, undefined);
    assert_m1.equal(route.settingsFrom, undefined);
    assert_m1.equal(route.start, true);
    assert_m1.equal(document.querySelector('nav[aria-label="Settings sections"]') === null, true);
  });
  it_m1("Escape closes Settings opened from the Run dialog's Fix button and returns to the dialog", async () => {
    await mount("?day=" + FIXTURE_DAY_WIRE_m1.day + "&start=1&settings=account&settingsFrom=run");
    assert_m1.ok(document.querySelector('nav[aria-label="Settings sections"]'));
    await act_m1(async () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    const route = parseRoute_m1(location.search);
    assert_m1.equal(route.settings, undefined);
    assert_m1.equal(route.settingsFrom, undefined);
    assert_m1.equal(route.start, true);
  });
  it_m1("Settings gear opens the surface, Close settings closes it and competing keys resolve one takeover", async () => {
    await mount("?settings=keyboard&archive=&explore=missing");
    assert_m1.ok(document.querySelector('[aria-label="Settings"]'));
    assert_m1.equal(document.querySelector('[aria-label="Session actions"]') === null, true);
    const cursor = Number(Reflect.get(Object(window.history.state), "hrDashboardRouteCursor"));
    await click(button("Back to app, Close settings"));
    assert_m1.equal(new URLSearchParams(location.search).has("settings"), false);
    assert_m1.equal(new URLSearchParams(location.search).has("archive"),false);
    assert_m1.equal(new URLSearchParams(location.search).has("explore"),false);
    await click(button("Settings"));
    assert_m1.equal(new URLSearchParams(location.search).has("settings"), true);
    assert_m1.equal(Reflect.get(Object(window.history.state), "hrDashboardRouteCursor"), cursor + 2);
    await historyMove("back");
    assert_m1.equal(new URLSearchParams(location.search).has("settings"), false);
    await historyMove("forward");
    assert_m1.equal(new URLSearchParams(location.search).has("settings"), true);
  });
});

const jobEndDate = () => document.querySelector<HTMLInputElement>('[data-settings-path^="annualDates."][data-settings-path$=".jobEndDate"] input[type="date"]');
let editedJobEndDate = "";
async function editHeadlessPreference() {
  const input = jobEndDate(); assert_m1.ok(input);
  editedJobEndDate = input.value === "2027-06-29" ? "2027-06-28" : "2027-06-29";
  await act_m1(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, editedJobEndDate); input.dispatchEvent(new Event("input", { bubbles: true })); });
  assert_m1.equal(jobEndDate()?.value, editedJobEndDate);
}
it_m1("asks before a sidebar section switch with an unsaved draft, and both answers work", async () => {
try {


  await mount("?settings=general");
  await editHeadlessPreference();
  const account = () => [...document.querySelectorAll<HTMLAnchorElement>('nav[aria-label="Settings sections"] a')].find(link => link.textContent?.trim() === "Account"); assert_m1.ok(account());
  await click(account()!);
  assert_m1.equal(document.body.textContent?.includes("Discard changes?"), true);
  await click(button("Keep editing"));
  assert_m1.equal(new URLSearchParams(location.search).get("settings"), "general");
  assert_m1.equal(jobEndDate()?.value, editedJobEndDate);
  await click(account()!);
  await click(button("Discard changes"));
  assert_m1.equal(new URLSearchParams(location.search).get("settings"), "account");
  await click(button("Back to app, Close settings"));
  assert_m1.equal(new URLSearchParams(location.search).has("settings"),false);

} finally {
await _afterEachFixture0();
}
});
it_m1.each(["?settings=archive"])("opens the first Settings section for retired Archive URL %s", async search => {
try {


  await mount(search);
  assert_m1.doesNotMatch(document.body.textContent ?? "", /Archive page removed/u);
  assert_m1.equal(document.querySelector('[aria-label="Archive"]') === null, true);
  assert_m1.equal(document.querySelector('a[href="?settings=archive"]') === null, true);
  assert_m1.deepEqual([...document.querySelectorAll('nav[aria-label="Settings sections"] a')].map(link => link.getAttribute("href")),
    ["general", "account", "spreadsheets", "records", "explorer", "activity", "keyboard"].map(id => `?settings=${id}`));
  assert_m1.equal(document.querySelector('nav[aria-label="Settings sections"] a[href="?settings=subscription"]') === null, true);
  await click(button("Back to app, Close settings"));
  assert_m1.equal(parseRoute_m1(location.search).archive, undefined);
  assert_m1.equal(parseRoute_m1(location.search).settings, undefined);
  assert_m1.ok(document.querySelector('[data-demo-row-id]'));

} finally {
await _afterEachFixture0();
}
});
it_m1("hidden queue shortcuts do not open a run behind Settings",async()=>{
try {


  await mount("?settings=keyboard");
  const before=location.search;
  for(const key of ["j","k","n","r","w","1"]){
    await act_m1(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true})));
  }
  assert_m1.equal(location.search,before);
  assert_m1.equal(document.querySelector('[role="dialog"][aria-label="Workflow Panel"]') === null, true);

} finally {
await _afterEachFixture0();
}
});
it_m1("passes canonical Queue outcomes through the mounted app and refreshes outcome-only changes", async () => {
  try {
    const original = FIXTURE_DAY_WIRE_m1.queueSurfaces.find(row => row.surfaceKind === "single"); assert_m1.ok(original);
    const canonical = { ...original, status: "done", endedAt: { state: "present", value: original.updatedAt }, gateOpenedAt: { state: "absent", reason: "No gate" }, outcome: { label: "Active", tone: "success" } };
    let current: Parameters<DashboardClient_m1["subscribeDay"]>[0] | undefined;
    const publish = async (overrides: Record<string, unknown>) => {
      const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1, queueSurfaces: [{ ...canonical, ...overrides }] });
      await act_m1(async () => current?.onDay(day));
      await settle();
    };
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`, {
      subscribeDay(input) {
        current = input;
        input.onDay(DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE_m1, queueSurfaces: [canonical] }));
        input.onState({ state: "live" }); return { select() {}, close() {} };
      },
    });
    const text = () => {
      const row = document.querySelector(`[data-demo-row-id="${original.runId}"]`); assert_m1.ok(row);
      return row.textContent ?? "";
    };
    assert_m1.match(text(), /Active/u);
    await publish({ outcome: { label: "Inactive", tone: "neutral" } });
    assert_m1.match(text(), /Inactive/u); assert_m1.doesNotMatch(text(), /Active/u);
    await publish({ outcome: undefined });
    assert_m1.doesNotMatch(text(), /Inactive|Active/u); assert_m1.match(text(), /Done/u);
    for (const [status, label] of [["running", "Running"], ["awaiting-approval", "Review"], ["failed", "Failed"], ["cancelled", "Cancelled"]]) {
      await publish({ status,
        endedAt: status === "running" || status === "awaiting-approval" ? { state: "absent", reason: "Run is active" } : canonical.endedAt,
        gateOpenedAt: status === "awaiting-approval" ? { state: "present", value: original.updatedAt } : canonical.gateOpenedAt,
      });
      assert_m1.doesNotMatch(text(), /Active/u); assert_m1.match(text(), new RegExp(label, "iu"));
    }
  } finally { await _afterEachFixture0(); }
});
it_m1("keeps served Logs failures while explicit mock composition selects mock Logs for the same run", async () => {
  try {
    const { DashboardClientError } = await import("../../../src/dashboard/client/index.js");
    let reads = 0;
    const search = `?day=${FIXTURE_DAY_WIRE_m1.day}&run=${FIXTURE_IDS_m1.openGateRun}&section=logs`;
    const client = await mount(search, {
      runDetail: async () => { reads++; throw new DashboardClientError({ kind: "network", retryable: true, message: "private transport detail" }); },
    }, workflows => servedWorkflowComposition(servedFixtureSources(workflows)));
    assert_m1.ok(reads > 0);
    assert_m1.ok(document.body.textContent?.includes("Could not load logs"));
    assert_m1.doesNotMatch(document.body.textContent ?? "", /Is this the right person\?|private transport detail/);
    assert_m1.ok([...document.querySelectorAll("button")].every(button => button.textContent?.trim() !== "Retry"), "a refused panel offers no client Retry; the server re-serves it");
    const failedReads = reads;
    await act_m1(async () => root?.render(createElement_m1(DashboardClientProvider_m1, { key: "mock-composition", client,
      children: createElement_m1(DashboardApp_m1, { workflowComposition: MOCK_WORKFLOW_COMPOSITION_m1 }) })));
    await settle();
    assert_m1.equal(reads, failedReads, "mock Logs ask for no panel");
    assert_m1.match(document.body.textContent ?? "", /Is this the right person\?/);
    assert_m1.doesNotMatch(document.body.textContent ?? "", /Could(?:n't| not) (?:load|refresh) logs|Logs unavailable|cross-source chronology unavailable/);
    const workflow = launchWorkflows(parseWorkflows(FIXTURE_BOOTSTRAP_m1.workflows))[0];
    assert_m1.ok(workflow);
    const composition = MOCK_WORKFLOW_COMPOSITION_m1([{ ...workflow, workflowId: "generic-served-workflow" }]);
    assert_m1.equal(composition.sources["person-lookup"], "hidden");
    assert_m1.ok(composition.harness?.LogPreview);
    assert_m1.equal(composition.sources["generic-served-workflow"], "served");
  } finally { await _afterEachFixture0(); }
});
it_m1("offers a Skip to run logs link that moves focus to the selected run logs", async () => {
  try {
    await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}&run=${FIXTURE_IDS_m1.openGateRun}&section=logs`);
    const skip = [...document.querySelectorAll("a")].find(link => link.textContent?.trim() === "Skip to run logs");
    assert_m1.ok(skip, "a run is selected, so the skip link is present");
    await act_m1(async () => { skip.click(); });
    assert_m1.equal(document.activeElement?.getAttribute("aria-label"), "Selected run logs");
  } finally { await _afterEachFixture0(); }
});
it_m1("passes the app client to a served Explorer read", async () => {
  try {
    const explorer = structuredClone(FIXTURE_EXPLORER_WIRE);
    let calls = 0;
    await mount("?explore=person-lookup&view=%7B%22explorerWorkflow%22%3A%22person-lookup%22%7D", {
      workflowExplorer: async () => { calls++; return { ...explorer, workflows: explorer.workflows.map(workflow => workflow.id === "person-lookup" ? { ...workflow, version: parseWorkflows(FIXTURE_BOOTSTRAP_m1.workflows).find(entry => entry.id === workflow.id)!.start.version } : workflow) }; },
    }, workflows => servedWorkflowComposition(servedFixtureSources(workflows)));
    assert_m1.equal(calls, 1);
    assert_m1.ok(document.querySelector('button[aria-label="About Search for person"]'), document.body.textContent ?? "");
    assert_m1.equal(document.body.textContent?.includes("If a run meets anything not listed here"), false);
    assert_m1.equal(document.body.textContent?.includes("Separation filed and Kuali document verified"), false);
  } finally { await _afterEachFixture0(); }
});
it_m1("failed and delayed day snapshots never render an empty or stale queue",async()=>{
try {


  let current: Parameters<DashboardClient_m1["subscribeDay"]>[0] | undefined;
  let old: Parameters<DashboardClient_m1["subscribeDay"]>[0] | undefined;
  await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}&run=${FIXTURE_IDS_m1.runningRun}`,{
    subscribeDay(input){old=current;current=input;if(input.day===FIXTURE_DAY_WIRE_m1.day) input.onDay(FIXTURE_DAY_WIRE_m1);return { select() {}, close(){} };},
  });
  await act_m1(async()=>{
    window.history.pushState({hrDashboardRouteCursor:1},"","/?day=2026-08-02");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  assert_m1.ok(document.querySelector('[role="status"][aria-label="Loading queue"][aria-busy="true"]'));
  await act_m1(async()=>old?.onDay(FIXTURE_DAY_WIRE_m1));
  assert_m1.equal(document.querySelector(`[data-demo-row-id="${FIXTURE_IDS_m1.runningRun}"]`) === null, true, "the prior day row must not remain mounted");
  await act_m1(async()=>current?.onDay({...FIXTURE_DAY_WIRE_m1,day:LocalDateSchema_m1.parse("2026-08-02"),queueSurfaces:[],statusCounts:[],workflowCounts:[],monthCounts:[]}));
  assert_m1.equal(document.querySelector('[role="status"][aria-label="Loading queue"]') === null, true, "the current loaded day must clear its loading skeleton");

} finally {
await _afterEachFixture0();
}
});
it_m1("an empty catalog is not a fabricated workflow queue",async()=>{
try {


  await mount("?sessionsPreview=empty",{bootstrap:async()=>({...FIXTURE_BOOTSTRAP_m1,workflows:[]})}, workflows => ({ ...MOCK_WORKFLOW_COMPOSITION_m1(workflows), servedDay: true }));
  assert_m1.match(document.body.textContent??"",/No workflows available/);
  assert_m1.ok(document.querySelector(".dashboard-queue-column .lucide-triangle-alert"));

} finally {
await _afterEachFixture0();
}
});
it_m1("a failed day displays its error, with no zero-count status controls",async()=>{
try {


  const {DashboardClientError}=await import("../../../src/dashboard/client/index.js");
  await mount(`?day=${FIXTURE_DAY_WIRE_m1.day}`,{subscribeDay(input){input.onState({state:"stopped",error:new DashboardClientError({kind:"network",message:"Queue transport failed"})});return { select() {}, close(){} };}});
  assert_m1.equal((document.body.textContent??"").split("Could not load the queue").length-1,1,"one queue failure notice");
  assert_m1.doesNotMatch(document.body.textContent??"",/Could not open this run/);
  assert_m1.ok([...document.querySelectorAll("button")].some(button => button.textContent?.trim()==="Retry"),"the queue notice offers Retry");
  assert_m1.doesNotMatch(document.body.textContent ?? "", /Queue transport failed/);
  assert_m1.equal(document.querySelector('[aria-label="Filter the queue by status"]') === null, true, "failed authority must not expose zero-count status controls");

} finally {
await _afterEachFixture0();
}
});

it_m1("native date history preserves a dirty Settings draft, then restores the accepted date", async () => {
try {


  await mount("?day=2026-08-02", {
    subscribeDay(input) {
      input.onDay({ ...FIXTURE_DAY_WIRE_m1, day: LocalDateSchema_m1.parse(input.day), queueSurfaces: [], statusCounts: [], workflowCounts: [], monthCounts: [] });
      input.onState({ state: "live" }); return { select() {}, close() {} };
    },
  });
  await click(button("Settings"));
  await editHeadlessPreference();
  const paths = [...document.querySelectorAll<HTMLAnchorElement>("a")].find(node => node.textContent === "Account"); assert_m1.ok(paths);
  await click(paths);
  await historyMove("back");
  await historyMove("back");
  await click(button("Keep editing"));
  assert_m1.equal(jobEndDate()?.value, editedJobEndDate);
  assert_m1.equal(new URLSearchParams(location.search).has("settings"), true);
  await historyMove("back"); await click(button("Discard changes")); await settle();
  assert_m1.equal(new URLSearchParams(location.search).get("day"), "2026-08-02");
  assert_m1.equal(new URLSearchParams(location.search).has("settings"), false);

} finally {
await _afterEachFixture0();
}
});
}
