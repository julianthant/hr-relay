// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { PRODUCT_WORKFLOW_COMPOSITION } from "../../../src/dashboard/app/workflow-sources.js";
import { CommandRequestSchema, CommandResultSchema, RunCommandRequestSchema, type CommandRequest } from "../../../src/rules/commands/commands.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { NotificationTargetSchema, type NotificationTarget } from "../../../src/models/notifications/notification-target.js";
import { MOCK_WORKFLOW_COMPOSITION, servedLogsComposition } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { projectDecision } from "../../../src/backend/runs/decisions/project-decision.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { serveNotificationList, serveReadyNotificationStatus, streamingRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined;
  await vi.dynamicImportSettled();
  document.body.replaceChildren(); localStorage.clear(); window.history.replaceState(null, "", "/");
});

const REFUSAL = "the run already finished or changed";
const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

async function mountApp(url: string, composition: typeof MOCK_WORKFLOW_COMPOSITION, logs = false, { day = FIXTURE_DAY_WIRE, interrupted = false } = {}) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const sent: CommandRequest[] = [];
  const reruns: unknown[] = [];
  const client = { ...transport,
    subscribeDay(input: Parameters<typeof transport.subscribeDay>[0]) {
      input.onDay(day); input.onState({ state: "live" });
      return logs ? streamingRunPanel(input, client) : { select() {}, close() {} };
    },
    async runDetail(...input: Parameters<typeof transport.runDetail>) {
      const detail = await transport.runDetail(...input);
      return !interrupted ? detail : { ...detail, header: { ...detail.header, status: "interrupted" as const }, decision: projectDecision("stalled", []),
        availableSections: detail.availableSections.filter(section => section === "logs") };
    },
    async executeCommand(raw: unknown) {
      const request = CommandRequestSchema.parse(raw); sent.push(request);
      return CommandResultSchema.parse({ state: "rejected", commandId: request.commandId, code: "invalid-state", message: "already terminal" });
    },
    rerunValues(input: unknown) { reruns.push(input); return transport.rerunValues(input); },
  };
  window.history.replaceState(null, "", url);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: composition }) })); await settle(); });
  return { host, sent, reruns };
}

const button = (scope: ParentNode, name: string) => {
  const found = [...scope.querySelectorAll<HTMLButtonElement>("button")].find(candidate => candidate.getAttribute("aria-label") === name || candidate.textContent === name);
  assert.ok(found, `missing ${name}`); return found;
};
const dialogButton = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, [role="alertdialog"] button')].find(candidate => candidate.textContent?.trim() === name);
  assert.ok(found, `no dialog button ${name}`); return found;
};
const click = (target: HTMLElement) => act(async () => { target.click(); await settle(); });
const rowOf = (title: string) => {
  const row = FIXTURE_DAY_WIRE.queueSurfaces.find(surface => surface.title === title); assert.ok(row, title);
  const element = document.querySelector<HTMLElement>(`[data-demo-row-id="${row.runId}"]`); assert.ok(element, `no row for ${title}`);
  return { row, element };
};
const strip = (text: string) => [...document.querySelectorAll('[role="alert"]')].filter(node => node.textContent === text).length;
function assertRunCommand(request: CommandRequest | undefined, type: string, row: { runId: string; rowRevision: number }, source: "queue" | "run-detail") {
  assert.ok(request !== undefined && !("targets" in request) && request.family === "run", "one run command");
  assert.equal(request.type, type);
  assert.deepEqual(request.target, { runId: row.runId, expectedVersion: row.rowRevision });
  assert.equal(request.source, source);
}

const QUEUE_CONFIRMED = [
  { title: "EID 10101010", action: "Delete run", confirm: "Delete run", type: "delete", feedback: "Could not delete" },
  { title: "Onboarding cohort — July stragglers", action: "Delete group", confirm: "Delete group", type: "delete", feedback: "Could not delete group" },
  { title: "Weekly HDH roster check (1)", action: "Cancel group", confirm: "Cancel the group", type: "cancel", feedback: "Could not cancel group" },
] as const;
for (const entry of QUEUE_CONFIRMED) it(`Queue ${entry.action} confirms, then sends ${entry.type} for the row and shows its refusal`, async () => {
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}`, MOCK_WORKFLOW_COMPOSITION);
  const { row, element } = rowOf(entry.title);
  await click(button(element, entry.action));
  assert.equal(f.sent.length, 0, "a destructive action asks first");
  await click(dialogButton(entry.confirm));
  assert.equal(f.sent.length, 1);
  assertRunCommand(f.sent[0], entry.type, row, "queue");
  assert.equal(strip(`${entry.feedback}: ${REFUSAL}`), 1);
});

it("Queue rename sends the typed name for the row and shows its refusal", async () => {
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}`, MOCK_WORKFLOW_COMPOSITION);
  const { row, element } = rowOf("EID 10873698");
  const title = element.querySelector<HTMLElement>("[data-demo-row-title]"); assert.ok(title);
  await act(async () => { title.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); await settle(); });
  const input = element.querySelector<HTMLInputElement>('input[aria-label="Run name"]'); assert.ok(input, "double-click opens the name field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Morning lookup");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await settle(); });
  assert.equal(f.sent.length, 1);
  const request = f.sent[0];
  assertRunCommand(request, "rename", row, "queue");
  assert.ok(request.family === "run" && request.type === "rename");
  assert.deepEqual(request.payload, { displayName: "Morning lookup" });
  assert.equal(strip(`Could not name this run…: ${REFUSAL}`), 1);
});

it("Queue Rerun opens the rerun values for the row and sends no command", async () => {
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}`, MOCK_WORKFLOW_COMPOSITION);
  const { row, element } = rowOf("EID 10555001");
  await click(button(element, "Rerun"));
  await vi.waitFor(() => assert.equal(f.reruns.length, 1));
  assert.deepEqual(f.reruns[0], { runId: row.runId, expectedVersion: row.rowRevision });
  assert.equal(f.sent.length, 0);
});

it("Queue retries the exact run whose worker never started without opening Rerun", async () => {
  const title = "EID 10555001";
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
    row.title !== title ? row : { ...row, status: "interrupted", failedLaunch: true, cardLine: "The worker could not start", actions: [{
      key: "retry-launch", label: "Retry", kind: "command", command: "retry",
      expectedVersion: row.rowRevision, intent: "primary", icon: "retry", placement: ["footer", "menu"],
    }] }) });
  const { sent, reruns } = await mountApp(`/?day=${day.day}`, MOCK_WORKFLOW_COMPOSITION, false, { day });
  const { element, row } = rowOf(title);
  assert.match(element.textContent ?? "", /The worker could not start/u);
  await click(button(element, "Retry"));
  assert.equal(sent.length, 1);
  assertRunCommand(sent[0], "retry", row, "queue");
  assert.equal(reruns.length, 0);
});

it("Queue group Retry sends one retry for each served failed member", async () => {
  const title = "Separation audit — August";
  const group = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.title === title);
  assert.ok(group?.surfaceKind === "operation");
  const failed = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => group.memberRunIds.includes(row.runId) && row.status === "failed");
  assert.equal(failed.length, 2);
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
    failed.includes(row) ? { ...row, actions: [...row.actions, {
      key: "retry-member", label: "Retry failed member", kind: "command", command: "retry",
      expectedVersion: row.rowRevision, intent: "primary", icon: "retry", placement: ["footer", "menu"],
    }] } : row) });
  const { sent, reruns } = await mountApp(`/?day=${day.day}`, MOCK_WORKFLOW_COMPOSITION, false, { day });
  await click(button(rowOf(title).element, "Retry 2 failed"));
  assert.equal(sent.length, 2);
  for (const row of failed) {
    const request = sent.find(request => !("targets" in request) && request.family === "run" && request.target.runId === row.runId);
    assertRunCommand(request, "retry", row, "queue");
  }
  assert.equal(reruns.length, 0);
});

it("a refused queue command's bell entry opens that run and leaves the list", async () => {
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}`, MOCK_WORKFLOW_COMPOSITION);
  const { row, element } = rowOf("EID 10101010");
  await click(button(element, "Delete run"));
  await click(dialogButton("Delete run"));
  assert.equal(f.sent.length, 1);
  const title = `Could not delete: ${REFUSAL}`;
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications"]'); assert.ok(bell);
  await click(bell);
  const entry = () => [...document.querySelectorAll<HTMLElement>("li.notice-row")].find(item => item.querySelector(".notice-title")?.textContent === title);
  const open = entry()?.querySelector<HTMLButtonElement>("button.notice-main"); assert.ok(open, "the refusal is listed");
  await click(open);
  assert.equal(new URLSearchParams(location.search).get("run"), row.runId);
  if (document.querySelector("li.notice-row") === null) await click(bell);
  assert.ok(entry() === undefined, "an opened local result is cleared");
});

it("Logs Stop on a running member sends cancel from run detail after one confirmation", async () => {
  const row = FIXTURE_DAY_WIRE.queueSurfaces.find(surface => surface.title === "EID 10480021"); assert.ok(row);
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}&run=${row.runId}&section=logs`, servedLogsComposition, true);
  const stop = await vi.waitFor(() => button(f.host, "Stop EID 10480021"));
  await click(stop);
  assert.equal(f.sent.length, 0, "Stop asks before sending a command");
  await click(dialogButton("Cancel the run"));
  assert.equal(f.sent.length, 1);
  assertRunCommand(f.sent[0], "cancel", row, "run-detail");
});

it("Logs More actions Rerun opens the rerun values for the open run and sends no command", async () => {
  const row = FIXTURE_DAY_WIRE.queueSurfaces.find(surface => surface.runId === FIXTURE_IDS.failedRun); assert.ok(row);
  const f = await mountApp(`/?day=${FIXTURE_DAY_WIRE.day}&run=${row.runId}&section=logs`, servedLogsComposition, true);
  const menu = await vi.waitFor(() => { const found = f.host.querySelector<HTMLButtonElement>('button[aria-label="More actions"]'); assert.ok(found); return found; });
  await click(menu);
  const rerun = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun"); assert.ok(rerun);
  await click(rerun);
  await vi.waitFor(() => assert.equal(f.reruns.length, 1));
  assert.deepEqual(f.reruns[0], { runId: row.runId, expectedVersion: row.rowRevision });
  assert.equal(f.sent.length, 0);
});

it("an interrupted run says so on a plain log line and is rerun from the Queue row and the run header", async () => {
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
    row.runId === FIXTURE_IDS.failedRun ? { ...row, status: "interrupted" } : row) });
  const row = day.queueSurfaces.find(surface => surface.runId === FIXTURE_IDS.failedRun);
  assert.ok(row);
  const f = await mountApp(`/?day=${day.day}&run=${row.runId}&section=logs`, servedLogsComposition, true, { day, interrupted: true });
  const log = await vi.waitFor(() => {
    const found = f.host.querySelector<HTMLElement>('[role="region"][aria-label="Run logs"]');
    const ending = [...found?.querySelectorAll("section") ?? []].at(-1);
    assert.equal(ending?.querySelector("h3")?.textContent, "Run interrupted");
    assert.equal(ending?.querySelector("h3")?.parentElement?.nextElementSibling?.textContent, "Run interrupted");
    assert.deepEqual([...ending?.querySelectorAll("time") ?? []].map(time => /^\d{1,2}:\d{2}:\d{2}\s[AP]M$/u.test(time.textContent ?? "")), [true]);
    return found!;
  });
  assert.ok(log.querySelector("form, button") === null, "the log asks nothing");

  await click(button(f.host, "More actions"));
  const header = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Rerun");
  assert.ok(header);
  await click(header);
  await vi.waitFor(() => assert.equal(f.reruns.length, 1));
  assert.deepEqual(f.reruns[0], { runId: row.runId, expectedVersion: row.rowRevision });

  await act(async () => root?.unmount());
  document.body.replaceChildren();
  const queue = await mountApp(`/?day=${day.day}`, MOCK_WORKFLOW_COMPOSITION, false, { day });
  const element = queue.host.querySelector<HTMLElement>(`[data-demo-row-id="${row.runId}"]`);
  assert.ok(element);
  await click(button(element, "Rerun"));
  await vi.waitFor(() => assert.equal(queue.reruns.length, 1));
  assert.deepEqual(queue.reruns[0], { runId: row.runId, expectedVersion: row.rowRevision });
  assert.deepEqual([...f.sent, ...queue.sent], []);
});

const NOTICE = { notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64),
  readState: "unread", state: "unread", occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "not-applicable" } } as const;
const commandNotice = (link: unknown) => ({ ...NOTICE, kind: "command", priority: true, severity: "warning", title: "Command notice", summary: "Open it", link });
const failedRun = RunIdSchema.parse(FIXTURE_IDS.failedRun);
const bulk = (type: "cancel" | "pause") => NotificationTargetSchema.parse({ kind: "bulk-result", bulkCommandId: "00000000-0000-4000-8000-000000000779", type, requestedCount: 1, notAttempted: [],
  days: { [failedRun]: FIXTURE_DAY_WIRE.day }, results: [{ outcome: "applied", runId: failedRun, commandId: "00000000-0000-4000-8000-00000000077a", replayed: false, detail: "Done." }] });

async function openNotice(notice: unknown, target: NotificationTarget) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const rows = NotificationWireSchema.array().parse([notice]);
  const client = { ...transport,
    notificationTarget: async () => target,
    subscribeDay(input: Parameters<typeof transport.subscribeDay>[0]) {
      input.onDay(FIXTURE_DAY_WIRE); serveNotificationList(input.rows, rows); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" }); return { select() {}, close() {} };
    },
  };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => PRODUCT_WORKFLOW_COMPOSITION }) })); await settle(); });
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]'); assert.ok(bell);
  await click(bell);
  const open = document.querySelector<HTMLButtonElement>("button.notice-main");
  assert.ok(open);
  open.focus();
  await click(open);
  await act(async () => { await settle(30); });
  return open;
}
const toasts = () => [...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent ?? "");

function assertPanelRefusal(open: HTMLButtonElement, expected: RegExp) {
  const panel = document.querySelector('[role="dialog"][aria-label="Notifications"]');
  assert.ok(panel !== null);
  const statuses = [...panel.querySelectorAll('[role="status"]')].filter(status => status.textContent !== "");
  assert.equal(statuses.length, 1);
  const status = statuses[0];
  assert.match(status.textContent ?? "", expected);
  assert.ok(status.closest('[aria-hidden="true"], [inert]') === null);
  assert.deepEqual(toasts(), []);
  assert.equal(document.body.textContent?.split(status.textContent ?? "").length, 2);
  assert.ok(document.activeElement === open);
  assert.equal(open.closest("li")?.dataset.unread, "true");
}

it("a cancel bulk result opens its result dialog in place", async () => {
  const target = bulk("cancel");
  await openNotice(commandNotice({ kind: "bulk-result", bulkCommandId: target.kind === "bulk-result" ? target.bulkCommandId : "" }), target);
  assert.ok(document.querySelector("[data-queue-bulk-result]"), "the bulk result dialog opens");
  assert.equal(new URLSearchParams(location.search).get("run"), null);
});

it("a pause bulk result has no destination and says so", async () => {
  const target = bulk("pause");
  const notice = commandNotice({ kind: "bulk-result", bulkCommandId: target.kind === "bulk-result" ? target.bulkCommandId : "" });
  const open = await openNotice(notice, target);
  assert.ok(document.querySelector("[data-queue-bulk-result]") === null);
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assertPanelRefusal(open, /^Could not open this notification$/u);
});

it("a recovery notice has no destination and says so", async () => {
  const commandId = "00000000-0000-4000-8000-000000000780";
  const request = RunCommandRequestSchema.parse({ commandId, requestedAt: "2026-08-03T17:00:00.000Z", requestedBy: "local-operator", source: "dashboard",
    family: "run", type: "cancel", target: { runId: failedRun, expectedVersion: 1 } });
  const open = await openNotice(commandNotice({ kind: "recovery", commandId }), { kind: "recovery", commandId: request.commandId, request });
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assertPanelRefusal(open, /^Could not open this notification$/u);
});

it("an archive notice is retired and says so", async () => {
  const notice = { ...NOTICE, kind: "notification", trigger: "failed", severity: "error", title: "Run failed", sourceEvent: { state: "available", kind: "run-failed" }, link: { kind: "run", runId: failedRun } };
  const open = await openNotice(notice, NotificationTargetSchema.parse({ kind: "archive", runId: failedRun, reportDigest: "b".repeat(64) }));
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assertPanelRefusal(open, /^Could not open this .*Archived notification targets are no longer available\.$/u);
});
