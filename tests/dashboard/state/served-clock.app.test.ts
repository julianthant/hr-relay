// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import * as logColumn from "../../../src/dashboard/app/workspace-log-column.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { PRODUCT_WORKFLOW_COMPOSITION, workflowComposition } from "../../../src/dashboard/app/workflow-sources.js";
import { CommandExecutor, type CommandExecutionScope } from "../../../src/dashboard/app/commands/command-executor.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { ToastProvider, TooltipProvider } from "../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createServedClock, ServedClockContext } from "../../../src/dashboard/state/served-clock.js";
import { SessionPanel } from "../../support/helpers/dashboard/sessions-host.js";
import { NotificationsPopover } from "../../../src/dashboard/surfaces/notifications/notifications-popover.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS, FIXTURE_NOW } from "../../support/helpers/dashboard/mock-world/fixture-day.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../support/helpers/dashboard/mock-world/fixture-start.js";
import { servedFixtureSources } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { launchWorkflows } from "../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { createRowStore } from "../../../src/dashboard/client/index.js";
import { serveNotificationList, serveReadyNotificationStatus } from "../../support/helpers/dashboard/serve-run-panel.js";
import { IsoInstantSchema, LocalDateSchema } from "../../../src/rules/identity/ids.js";

const appRenders = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../../src/dashboard/app/navigation/date-state-model.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/app/navigation/date-state-model.js")>();
  return { ...actual, resolveDateSelection: (...args: Parameters<typeof actual.resolveDateSelection>) => { appRenders.count += 1; return actual.resolveDateSelection(...args); } };
});

const sessionRenders = vi.hoisted(() => ({ view: 0, card: 0 }));
vi.mock("../../../src/dashboard/surfaces/sessions/sessions-view.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/surfaces/sessions/sessions-view.js")>();
  return { ...actual, SessionsView: (props: Parameters<typeof actual.SessionsView>[0]) => { sessionRenders.view += 1; return actual.SessionsView(props); } };
});
vi.mock("../../../src/dashboard/surfaces/sessions/worker-card.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/surfaces/sessions/worker-card.js")>();
  return { ...actual, WorkerCard: (props: Parameters<typeof actual.WorkerCard>[0]) => { sessionRenders.card += 1; return actual.WorkerCard(props); } };
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root | undefined;
let monotonic = 0;
afterEach(async () => {
  await act(async () => root?.unmount()); root = undefined;
  document.body.replaceChildren(); localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); window.history.replaceState(null, "", "/");
});
const fakeClock = () => {
  monotonic = 0;
  vi.spyOn(performance, "now").mockImplementation(() => monotonic);
  const wallStart = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => wallStart + monotonic);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
};
const tick = (ms: number) => act(async () => { monotonic += ms; vi.advanceTimersByTime(ms); });

it("ten ticks re-render no part of a collapsed Sessions panel", async () => {
  fakeClock();
  const client = createDashboardClient({ baseUrl: "http://sessions.test", fetchImpl: async () => { throw new Error("no request is expected"); } });
  const scope: CommandExecutionScope = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const binding = { client, executor: new CommandExecutor(() => scope), scope, day: FIXTURE_DAY_WIRE.day, now: () => FIXTURE_NOW,
    dayState: { rows: createRowStore(), queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: () => () => {}, request: scope.dayRequest, day: { state: "loaded" as const, value: FIXTURE_DAY_WIRE }, connection: { state: "live" as const }, refresh() {} } };
  const served = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(served, servedFixtureSources(served));
  const clock = createServedClock(FIXTURE_NOW);
  let commits = 0;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root?.render(createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(ToastProvider, null,
    createElement(Profiler, { id: "sessions", onRender: () => { commits += 1; } }, createElement(SessionPanel, { catalog, binding, open: false, onOpenChange() {} })))))));
  await act(async () => {});
  assert.ok(document.querySelector('button[aria-label="Sessions console"]'), "the sidebar toggle is drawn");
  const drawn = commits;
  for (let second = 0; second < 10; second += 1) await tick(1000);
  assert.equal(commits, drawn, "a tick re-rendered the collapsed Sessions panel");
});

it("ten minutes of ticks re-render LoadedApp never, while the open inbox's age advances", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const boot = await transport.bootstrap();
  const occurredAt = new Date(Date.parse(boot.serverClock.now) - 5 * 60_000).toISOString();
  const notification = NotificationWireSchema.parse({ notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64),
    readState: "unread", state: "unread", occurredAt, revision: 1, kind: "notification", trigger: "failed", severity: "error", title: "Run failed",
    context: { state: "available", subject: "Canonical history", workflow: "Person Lookup" }, sourceEvent: { state: "available", kind: "run-failed" }, link: { kind: "run", runId: FIXTURE_DAY_WIRE.queueSurfaces[0].runId } });
  const client = { ...transport, bootstrap: async () => boot,
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
      input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) }); serveNotificationList(input.rows, [notification]); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" });
      return { select() {}, close() {} };
    } };
  fakeClock();
  const host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => workflowComposition(PRODUCT_WORKFLOW_COMPOSITION.sources) }) })); await new Promise(resolve => setTimeout(resolve, 20)); });
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]'); assert(bell);
  await act(async () => { bell.click(); await new Promise(resolve => setTimeout(resolve, 10)); });
  const age = () => [document.querySelector(".notice-age")?.textContent, document.querySelector(".notice-age")?.getAttribute("aria-label")];
  assert.deepEqual(age(), ["5m", "5 min ago"]);
  const drawn = appRenders.count;
  assert.ok(drawn > 0);
  for (let minute = 0; minute < 10; minute += 1) await tick(60_000);
  assert.deepEqual(age(), ["15m", "15 min ago"]);
  assert.equal(appRenders.count, drawn, "a tick re-rendered LoadedApp");
});

it("ten ticks re-render neither an open Sessions panel nor its worker cards, while their elapsed texts advance", async () => {
  fakeClock();
  const client = createDashboardClient({ baseUrl: "http://sessions.test", fetchImpl: async () => { throw new Error("no request is expected"); } });
  const scope: CommandExecutionScope = { actorId: "local-operator", client, authority: {}, dayRequest: {} };
  const served = launchWorkflows(parseWorkflows(FIXTURE_START_PICKER_BOOTSTRAP.workflows));
  const catalog = buildWorkflowCatalog(served, servedFixtureSources(served));
  const clock = createServedClock(FIXTURE_NOW);
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const elapsed = () => [...host.querySelectorAll("article footer > span:first-child")].map(span => span.textContent).join("|");
  for (const day of [FIXTURE_DAY_WIRE, { ...FIXTURE_DAY_WIRE, workerCards: [], unavailableWorkerCards: [] }]) {
    const binding = { client, executor: new CommandExecutor(() => scope), scope, day: FIXTURE_DAY_WIRE.day, now: () => FIXTURE_NOW,
      dayState: { rows: createRowStore(), queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: () => () => {}, request: scope.dayRequest, day: { state: "loaded" as const, value: day }, connection: { state: "live" as const }, refresh() {} } };
    await act(async () => root?.render(createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(ToastProvider, null,
      createElement(SessionPanel, { catalog, binding, open: true, onOpenChange() {} }))))));
    await act(async () => {});
    const views = sessionRenders.view, cards = sessionRenders.card, seen = [elapsed()];
    for (let second = 0; second < 10; second += 1) { await tick(1000); seen.push(elapsed()); }
    assert.equal(sessionRenders.view, views, "a tick re-rendered the open Sessions panel");
    assert.equal(sessionRenders.card, cards, "a tick re-rendered a worker card");
    if (day.workerCards.length > 0) assert.equal(new Set(seen).size, seen.length, "the workers' elapsed texts did not advance on every tick");
  }
});

it("an updated notification shows its new age at once, even when the label it had matches", async () => {
  fakeClock();
  const clock = createServedClock(FIXTURE_NOW);
  const at = (seconds: number) => new Date(Date.parse(FIXTURE_NOW) + seconds * 1000).toISOString();
  const item = (occurredAt: string) => ({ id: "n-1", title: "Run failed", subject: "", workflow: "", detail: "", tone: "danger" as const,
    age: "served age", at: occurredAt, read: false, action: "Open log", destination: { kind: "none" as const } });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const draw = (occurredAt: string) => act(async () => root?.render(createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null,
    createElement(NotificationsPopover, { state: { state: "ready", items: [item(occurredAt)], pinned: [] }, view: { open: true, onOpenChange() {}, show: "all", onShow() {} },
      actions: { canAct: () => true, canClear: () => true, onReadAll() {}, onClear() {}, onClearAll() {}, onOpen() {} } })))));
  const age = () => [document.querySelector(".notice-age")?.textContent, document.querySelector(".notice-age")?.getAttribute("aria-label")];
  await draw(at(-70));
  assert.deepEqual(age(), ["1m", "1 min ago"]);
  await tick(40_000);
  assert.deepEqual(age(), ["1m", "1 min ago"]);
  await draw(at(-30));
  assert.deepEqual(age(), ["1m", "1 min ago"]);
  await tick(10_000);
  assert.deepEqual(age(), ["1m", "1 min ago"]);
  await tick(40_000);
  assert.deepEqual(age(), ["2m", "2 min ago"]);
});

it.each([undefined, "2026-08-18"])("keeps the mounted draft through a failed wake check and reconnect on day %s", async day => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const boot = await transport.bootstrap();
  const days: string[] = [];
  const wake = Promise.withResolvers<never>();
  let reads = 0;
  let stream: Parameters<typeof transport.subscribeDay>[0] | undefined;
  const client = { ...transport, bootstrap: async () => {
    reads += 1;
    if (reads === 2) return wake.promise;
    const now = reads === 1 ? "2026-08-20T06:59:00.000Z" : "2026-08-20T07:01:00.000Z";
    return { ...boot, serverClock: { ...boot.serverClock, now: IsoInstantSchema.parse(now) } };
  }, subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
    stream = input;
    days.push(input.day);
    input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) });
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  } };
  vi.spyOn(logColumn, "WorkspaceLogColumn").mockImplementation(() => createElement("input", { "aria-label": "Draft" }));
  window.history.replaceState(null, "", day ? "/?day=" + day : "/?run=" + FIXTURE_IDS.doneRun);
  fakeClock();
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const dashboard = createElement(DashboardApp, { workflowComposition: () => workflowComposition(PRODUCT_WORKFLOW_COMPOSITION.sources) });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: dashboard })));
  const columns = host.querySelector(".dashboard-panel-columns");
  assert.ok(columns && stream);
  const draft = columns.querySelector<HTMLInputElement>('input[aria-label="Draft"]');
  assert.ok(draft);
  draft.value = "draft";
  draft.dispatchEvent(new Event("input", { bubbles: true }));
  const selected = () => new URL(window.location.href).searchParams.get("run");
  const shortcut = async (key: string, handled: boolean) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => { window.dispatchEvent(event); });
    assert.equal(event.defaultPrevented, handled);
  };
  const checkHidden = async () => {
    assert.equal(columns.getAttribute("aria-busy"), "true");
    for (const key of ["j", "k", "n", "r"]) await shortcut(key, false);
    assert.equal(selected(), FIXTURE_IDS.doneRun);
    assert.ok(draft.isConnected);
    assert.equal(draft.value, "draft");
  };
  const wall = Date.now();
  vi.mocked(Date.now).mockImplementation(() => wall + 120_000 + monotonic);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  if (!day) await checkHidden();
  assert.ok(!host.textContent?.includes("Could not check the date"));
  await act(async () => { wake.reject(new Error("offline")); });
  await tick(3000);
  await act(async () => stream?.onState({ state: "live" }));
  assert.equal(reads, 2);
  assert.equal(columns.getAttribute("aria-busy"), String(!day));
  assert.equal(host.textContent?.includes("Could not check the date"), !day);
  assert.equal(Boolean(host.querySelector('button[aria-label="Retry"]')), !day);
  if (!day) await checkHidden();
  await act(async () => stream?.onState({ state: "reconnecting" }));
  await act(async () => stream?.onState({ state: "live" }));
  assert.equal(reads, 3);
  assert.equal(days.at(-1), day ?? "2026-08-20");
  assert.equal(columns.getAttribute("aria-busy"), "false");
  assert.ok(host.querySelector(".dashboard-panel-columns") === columns && draft.isConnected);
  assert.equal(draft.value, "draft");
  if (!day) {
    await shortcut("n", true);
    assert.ok(selected() && selected() !== FIXTURE_IDS.doneRun);
  }
});
