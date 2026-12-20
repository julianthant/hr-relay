// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { parseRoute } from "../../../src/dashboard/app/navigation/url-state.js";
import { PRODUCT_WORKFLOW_COMPOSITION, workflowComposition, type WorkflowSourcePolicy } from "../../../src/dashboard/app/workflow-sources.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { FIXTURE_FAILURE_SECTIONS } from "../../support/fixtures/dashboard/run-detail/receipts-failures.js";
import { serveNotificationList, serveReadyNotificationStatus, streamingRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { LocalDateSchema } from "../../../src/rules/identity/ids.js";
import type { NotificationDestination } from "../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../src/models/dashboard/bootstrap.js";
import { RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { NotificationTargetSchema } from "../../../src/models/notifications/notification-target.js";
import { QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { CommandResultSchema, NotificationCommandRequestSchema, RunCommandRequestSchema } from "../../../src/rules/commands/commands.js";
import { CrossDateSearchPageSchema, type CrossDateSearchQueryInput } from "../../../src/models/dashboard/search.js";
import { zeroMatchSearchPage } from "../../support/helpers/dashboard/search-page-fixtures.js";
import { notificationTargetUnavailable } from "../../../src/dashboard/app/navigation/run-navigation.js";

const requested = vi.hoisted(() => ({ target: undefined as NotificationDestination | undefined, linkRunId: undefined as string | undefined }));
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
Reflect.set(globalThis, "cancelAnimationFrame", clearTimeout);
let root: Root | undefined;
Element.prototype.scrollIntoView = () => {};
afterEach(async () => { requested.linkRunId = undefined; await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); window.history.replaceState(null, "", "/"); });
function rowAction(title: string, label: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLElement>("li.notice-row")].find(item => item.querySelector(".notice-title")?.textContent === title); assert(row, title);
  const found = row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`); assert(found, label); return found;
}

type Intercept = (path: string, respond: () => Promise<Response>, init?: RequestInit) => Promise<Response>;

async function mountInbox(missing: boolean, mixed: boolean, view?: Readonly<Record<string, string>>, intercept?: Intercept) {
  const sources: WorkflowSourcePolicy = PRODUCT_WORKFLOW_COMPOSITION.sources;
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) =>
    intercept === undefined ? app.request(url, init) : intercept(new URL(url).pathname, async () => app.request(url, init), init) });
  const reads: string[] = [];
  const dayRows = FIXTURE_DAY_WIRE.queueSurfaces.map(row => mixed && row.runId === FIXTURE_IDS.failedRun ? QueueSurfaceWireSchema.parse({ ...row, workflowId: "separations" }) : row);
  const target = requested.target; assert(target && (target.kind === "run" || target.kind === "failure" || target.kind === "command-result" || target.kind === "bulk-result"));
  const common = { notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), readState: "unread", state: "unread", occurredAt: "2026-08-03T17:00:00Z", revision: 1 };
  const waiting = target.kind === "run" && target.runId === FIXTURE_IDS.openGateRun;
  const notification = NotificationWireSchema.parse(target.kind === "bulk-result"
    ? { ...common, kind: "command", priority: true, severity: "warning", title: "Retry: partial result", summary: "1 applied", context: { state: "not-applicable" }, sourceEvent: { state: "available", kind: "bulk-incomplete" }, link: { kind: "bulk-result", bulkCommandId: target.bulkCommandId } }
    : target.kind === "command-result"
    ? { ...common, kind: "command", priority: true, severity: "error", title: "Cancel run: rejected", summary: "The run already finished.", context: { state: "not-applicable" }, sourceEvent: { state: "available", kind: "command-refused" }, link: { kind: "command-result", commandId: target.commandId } }
    : { ...common, kind: "notification", trigger: waiting ? "gate-waiting" : "failed", severity: waiting ? "warning" : "error", title: waiting ? "Run waiting" : "Run failed", context: { state: "available", subject: "Canonical history", workflow: mixed ? "Separations" : "Person Lookup" }, sourceEvent: { state: "available", kind: waiting ? "gate-opened" : "run-failed" }, link: target.kind === "failure" ? { kind: "failure", runId: target.runId, failureId: target.failureId } : { kind: "run", runId: requested.linkRunId ?? target.runId } });
  const client = { ...transport,
    notificationTarget: async () => requested.linkRunId !== undefined && target.kind === "run" ? { ...target, linkedRunId: RunIdSchema.parse(requested.linkRunId) } : target,
    bootstrap: async () => { const boot = await transport.bootstrap(); return mixed ? { ...boot, workflows: [...boot.workflows, WorkflowBootstrapPrimitiveSchema.parse({ ...boot.workflows[0], id: "separations", code: "sep", label: "Separations" })] } : boot; },
    runDetail: async (id: string) => { const detail = await transport.runDetail(id); return mixed && id === FIXTURE_IDS.failedRun ? RunDetailWireSchema.parse({ ...detail, header: { ...detail.header, workflowId: "separations" } }) : detail; },
    dashboardDay: async (day: string) => { reads.push(day); return { ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), queueSurfaces: missing ? [] : dayRows }; },
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
      input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day), queueSurfaces: dayRows }); serveNotificationList(input.rows, [notification]); input.onState({ state: "live" }); return streamingRunPanel(input, client);
    },
  };
  window.history.replaceState(null, "", `/?day=2026-08-02${view ? `&view=${encodeURIComponent(JSON.stringify(view))}` : ""}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => workflowComposition(sources) }) })));
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]'); assert(bell);
  await act(async () => bell.click());
  const targetButton = document.querySelector<HTMLButtonElement>("button.notice-main"); assert(targetButton);
  return { host, reads, sources, bell, targetButton };
}

async function mount(missing = false, mixed = false, view?: Readonly<Record<string, string>>) {
  const mounted = await mountInbox(missing, mixed, view);
  await act(async () => { mounted.targetButton.click(); await new Promise(resolve => setTimeout(resolve, 30)); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  return mounted;
}
it("opens canonical historical run detail while the run's workflow is served", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  const row = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === runId); assert(row);
  assert.equal(PRODUCT_WORKFLOW_COMPOSITION.sources[row.workflowId], "served");
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const { host, reads, sources } = await mount();
  assert.equal(sources[row.workflowId], "served");
  assert.deepEqual(reads, [FIXTURE_DAY_WIRE.day]);
  const params = new URLSearchParams(location.search);
  assert.equal(params.get("run"), runId);
  assert.equal(params.get("day"), FIXTURE_DAY_WIRE.day);
  const section = FIXTURE_FAILURE_SECTIONS[FIXTURE_IDS.failedRun].failure;
  assert(section.section === "failure" && section.payload.state === "available");
  assert(host.querySelector(`section[aria-labelledby$="${section.payload.value.failureId}"]`));
  assert.equal(host.textContent?.includes("Source order · cross-source chronology unavailable"), false);
  assert.equal(host.textContent?.includes("Run unavailable"), false);
});
it("opens a stored command result on the run's own day, not the displayed day", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  const commandId = "00000000-0000-4000-8000-000000000777";
  const request = RunCommandRequestSchema.parse({ commandId, requestedAt: "2026-08-03T17:00:00.000Z", requestedBy: "local-operator", source: "dashboard", family: "run", type: "cancel", target: { runId, expectedVersion: 1 } });
  const result = CommandResultSchema.parse({ state: "rejected", commandId, code: "invalid-state", message: "The run already finished." });
  requested.target = { kind: "command-result", commandId: request.commandId, day: FIXTURE_DAY_WIRE.day, request, result };
  const { host } = await mount();
  const params = new URLSearchParams(location.search);
  assert.equal(params.get("run"), runId);
  assert.equal(params.get("day"), FIXTURE_DAY_WIRE.day);
  assert.equal(host.textContent?.includes("Run unavailable"), false);
});
function storedCommandResult() {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  const commandId = "00000000-0000-4000-8000-000000000778";
  const request = RunCommandRequestSchema.parse({ commandId, requestedAt: "2026-08-03T17:00:00.000Z", requestedBy: "local-operator", source: "dashboard", family: "run", type: "cancel", target: { runId, expectedVersion: 1 } });
  const result = CommandResultSchema.parse({ state: "rejected", commandId, code: "invalid-state", message: "The run already finished." });
  return { kind: "command-result" as const, commandId: request.commandId, day: FIXTURE_DAY_WIRE.day, request, result };
}
const PREVIEW_VIEW = { preview: "separations" };
const viewParam = () => JSON.parse(new URLSearchParams(location.search).get("view") ?? "{}") as Record<string, unknown>;
it("opens a stored command result out of an open workflow preview", async () => {
  requested.target = storedCommandResult();
  await mount(false, false, PREVIEW_VIEW);
  assert.equal(new URLSearchParams(location.search).get("run"), FIXTURE_IDS.failedRun);
  const view = viewParam();
  assert.equal(view.preview ?? null, null);
});
it("refuses a stored command result whose run is gone and keeps the preview", async () => {
  requested.target = storedCommandResult();
  await mount(true, false, PREVIEW_VIEW);
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assert.equal(viewParam().preview, "separations");
});
it("opens a stored bulk row on its own day through validated navigation, and refuses a gone run", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  const gone = RunIdSchema.parse("00000000-0000-4000-8000-00000000f00d");
  requested.target = NotificationTargetSchema.parse({ kind: "bulk-result", bulkCommandId: "00000000-0000-4000-8000-000000000779", type: "retry", requestedCount: 2, notAttempted: [gone], days: { [runId]: FIXTURE_DAY_WIRE.day },
    results: [{ outcome: "applied", runId, commandId: "00000000-0000-4000-8000-00000000077a", replayed: false, detail: "Retry started." }] });
  await mount(false, false, PREVIEW_VIEW);
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-queue-bulk-result] button')];
  assert.equal(rows().length, 2);
  await act(async () => { rows()[1].click(); await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.equal(new URLSearchParams(location.search).get("run"), null); assert.equal(viewParam().preview, "separations");
  assert(document.body.textContent?.includes("Run unavailable"));
}, 15_000);
it("opens the exact failure step through the existing Logs initial focus input", async () => {
  const section = FIXTURE_FAILURE_SECTIONS[FIXTURE_IDS.failedRun].failure;
  assert(section.section === "failure" && section.payload.state === "available");
  const failureId = section.payload.value.failureId;
  requested.target = { kind: "failure", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), failureId, day: FIXTURE_DAY_WIRE.day };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const top = this.getAttribute("aria-labelledby")?.endsWith(failureId) ? 1200 : 0;
    return { x: 0, y: top, top, left: 0, right: 100, bottom: top + 100, width: 100, height: 100, toJSON() {} };
  });
  const { host } = await mount();
  const view = parseRoute(location.search).view;
  assert.deepEqual(view?.logFailure, { runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), failureId });
  const step = host.querySelector<HTMLElement>(`section[aria-labelledby$="${failureId}"]`); assert(step);
  assert.equal(step.closest<HTMLElement>(".overflow-y-auto")?.scrollTop, 1200);
  assert.equal(host.textContent?.includes(notificationTargetUnavailable()), false);
});
const notificationsDialog = () => document.querySelector('[role="dialog"][aria-label="Notifications"]');
const OPEN_ERROR = "Couldn't open this run";

it("announces a failed run read in the modal and retries the focused unread row", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.openGateRun);
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const failed = Promise.withResolvers<Response>();
  let reads = 0;
  const commands: unknown[] = [];
  const { host, targetButton } = await mountInbox(false, false, undefined, (path, respond, init) => {
    if (path === "/api/v1/commands") commands.push(init?.body);
    return path === `/api/v1/runs/${runId}` && ++reads === 1 ? failed.promise : respond();
  });
  const panel = notificationsDialog(); assert(panel);
  const status = panel.querySelector('[role="status"]'); assert(status);
  const unread = panel.querySelector<HTMLInputElement>('input[value="unread"]'); assert(unread);
  await act(async () => unread.click());
  targetButton.focus();
  await act(async () => { targetButton.click(); targetButton.click(); });
  assert.equal(reads, 1);
  assert.equal(status.textContent, "");
  await act(async () => failed.resolve(Response.json({}, { status: 503 })));
  assert.equal(status.textContent, OPEN_ERROR);
  assert.equal(panel.querySelector('[role="status"]') === status, true);
  assert.equal(document.activeElement === targetButton, true);
  assert.equal(targetButton.closest("li")?.dataset.unread, "true");
  assert.equal(unread.checked, true);
  assert(host.closest('[aria-hidden="true"]'));
  assert.equal(document.body.textContent?.split(OPEN_ERROR).length, 2);
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assert.deepEqual(commands, []);

  const changes: MutationRecord[] = [];
  const observer = new MutationObserver(records => changes.push(...records));
  observer.observe(status, { subtree: true, childList: true, characterData: true });
  const all = panel.querySelector<HTMLInputElement>('input[value="all"]'); assert(all);
  await act(async () => all.click());
  await act(async () => unread.click());
  observer.disconnect();
  assert.deepEqual(changes, []);

  await act(async () => targetButton.click());
  assert.equal(new URLSearchParams(location.search).get("run"), runId);
  assert.equal(notificationsDialog() === null, true);
  assert(host.querySelector('[aria-label="Selected run logs"]'));
  assert.equal(document.body.textContent?.includes(OPEN_ERROR), false);
  assert.deepEqual(commands.map(body => {
    if (typeof body !== "string") throw new Error("command body must be JSON text");
    return NotificationCommandRequestSchema.parse(JSON.parse(body)).type;
  }), ["notification-read"]);
});

it.each(["ready", "refused"])("ignores a late %s run read after Escape and reopening Notifications", async outcome => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun);
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  let reads = 0, writes = 0;
  const { bell, targetButton } = await mountInbox(false, false, undefined, async (path, respond) => {
    if (path === "/api/v1/commands") writes++;
    if (path !== `/api/v1/runs/${runId}`) return respond();
    reads++;
    await held.promise;
    return outcome === "ready" ? respond() : Response.json({}, { status: 503 });
  });
  await act(async () => targetButton.click());
  assert.equal(reads, 1);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(notificationsDialog() === null, true);
  await vi.waitFor(() => assert.equal(document.activeElement === bell, true));
  await act(async () => bell.click());
  const panel = notificationsDialog(); assert(panel);
  await act(async () => held.resolve());
  assert.equal(notificationsDialog() === panel, true);
  assert.equal(document.body.textContent?.includes(OPEN_ERROR), false);
  assert.equal(new URLSearchParams(location.search).get("run"), null);
  assert.equal(writes, 0);
  assert(panel.querySelector("li[data-unread=true]"));
});

it("keeps newer Logs navigation when an earlier notification run read settles", async () => {
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun), selected = FIXTURE_IDS.openGateRun;
  requested.target = { kind: "run", runId, day: FIXTURE_DAY_WIRE.day };
  const held = Promise.withResolvers<void>();
  let reads = 0, writes = 0;
  const { host, targetButton } = await mountInbox(false, false, undefined, async (path, respond) => {
    if (path === "/api/v1/commands") writes++;
    if (path === `/api/v1/runs/${runId}`) { reads++; await held.promise; }
    return respond();
  });
  await act(async () => targetButton.click());
  assert.equal(reads, 1);
  await act(async () => {
    window.history.replaceState(window.history.state, "", `/?day=${FIXTURE_DAY_WIRE.day}&run=${selected}&section=logs`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  const logs = await vi.waitFor(() => {
    const panel = host.querySelector('[aria-label="Selected run logs"]'); assert(panel); return panel;
  });
  await act(async () => held.resolve());
  assert.equal(parseRoute(location.search).run, selected);
  assert.equal(host.querySelector('[aria-label="Selected run logs"]') === logs, true);
  assert.equal(writes, 0);
  assert(notificationsDialog()?.querySelector("li[data-unread=true]"));
});
it("opens a delegated run's notice on its host run and closes the list", async () => {
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  requested.linkRunId = "00000000-0000-4000-8000-00000000c41d";
  await mount();
  assert.equal(new URLSearchParams(location.search).get("run"), FIXTURE_IDS.failedRun);
  assert.ok(document.querySelector("li.notice-row") === null, "opening an item closes the list");
});
it("mounts served inbox controls and reports only the served search authority total", async () => {
  const { app } = createFixtureBff();
  let rows = NotificationWireSchema.array().parse([{ kind: "notification", notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), trigger: "storage", readState: "unread", state: "unread", severity: "warning", title: "Storage degraded", occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "not-applicable" }, sourceEvent: { state: "available", kind: "storage-degraded" }, link: { kind: "storage" } }]);
  const writes: unknown[] = [], queries: string[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/notifications") return Response.json(rows);
    if (path.endsWith("/target")) return Response.json({ kind: "storage" });
    if (path === "/api/v1/commands") {
      const body = init?.body; if (typeof body !== "string") throw new Error("command body must be JSON text");
      const command = NotificationCommandRequestSchema.parse(JSON.parse(body)); writes.push(command);
      rows = NotificationWireSchema.array().parse(rows.map(row => ({ ...row, revision: 2, state: "read", readState: "read" })));
      const notificationId = rows[0].notificationId;
      return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "notification", notificationId }],
        notificationReceipt: { actorId: command.target.actorId, changes: [{ notificationId, revision: 2 }] } });
    }
    return app.request(url, init);
  } });
  const client = { ...transport,
    searchRuns: async (query: CrossDateSearchQueryInput) => { queries.push(query.q); return CrossDateSearchPageSchema.parse({ ...zeroMatchSearchPage(), totalMatches: 1, results: [{ runId: FIXTURE_IDS.failedRun, traceId: "pl-120000-0099", workflowId: "person-lookup", partitionDay: FIXTURE_DAY_WIRE.day, registration: { state: "registered", label: "Person Lookup", code: "pl", categoryId: "people" }, state: "done", shape: "single", dryRun: true, priority: "bulk", systems: [], runNumber: { state: "absent", reason: "not recorded" }, retryOf: { state: "absent", reason: "first" }, enqueuedAt: "2026-08-03T12:00:00Z", endedAt: { state: "absent", reason: "not recorded" }, match: { field: "actor", strength: "exact" }, metadata: { subject: { state: "available", value: "Exact served subject" }, actor: { state: "available", value: "local-operator" }, version: 1, failureCode: null, evidence: { receipt: false, failure: false, diagnostic: false } } }] }); },
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => { input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) }); serveNotificationList(input.rows, rows); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" }); return { select() {}, close() {} }; },
  };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => PRODUCT_WORKFLOW_COMPOSITION }) })); await new Promise(resolve => setTimeout(resolve, 20)); });
  const bell = host.querySelector<HTMLButtonElement>('button[aria-label="Notifications, 1 unread"]'); assert(bell);
  await act(async () => bell.click());
  assert(document.body.textContent?.includes("Storage degraded")); assert.equal(document.body.textContent?.includes("Canonical history"), false);
  const read = rowAction("Storage degraded", "Mark as read");
  await act(async () => { read.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(writes.length, 1); assert(host.querySelector('button[aria-label="Notifications, 0 unread"]'));
  assert.equal(queries.length, 0);
  const search = host.querySelector<HTMLButtonElement>('button[aria-label="Search"]'); assert(search);
  await act(async () => search.click());
  await vi.waitFor(() => { assert.equal(queries.length, 1); assert(document.body.textContent?.includes("Exact served subject")); });
  assert.equal([...document.querySelectorAll(".search-palette-row")].filter(row => row.textContent?.includes("Exact served subject")).length, 1);
  const query = document.querySelector<HTMLInputElement>('input[aria-label="Search Relay"]'); assert(query);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(query, "local-operator");
    query.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await vi.waitFor(() => assert(queries.includes("local-operator")));
  await vi.waitFor(() => assert(document.body.textContent?.includes("Exact served subject")));
});
it("shows a storage notice as dismiss-only text that opens nothing", async () => {
  const { app } = createFixtureBff();
  const rows = NotificationWireSchema.array().parse([{ kind: "notification", notificationId: "00000000-0000-4000-8000-000000000111", actorId: "local-operator", channel: "ping", count: 213, publicationId: "a".repeat(64), trigger: "storage", readState: "read", state: "read", severity: "warning", title: "Storage needs attention", occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "storage", concern: "backup" }, sourceEvent: { state: "available", kind: "storage-degraded" }, link: { kind: "storage" } }]);
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/notifications") return Response.json(rows);
    if (path.endsWith("/target")) return Response.json({ kind: "storage" });
    return app.request(url, init);
  } });
  const client = { ...transport,
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => { input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) }); serveNotificationList(input.rows, rows); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" }); return { select() {}, close() {} }; },
  };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => PRODUCT_WORKFLOW_COMPOSITION }) })); await new Promise(resolve => setTimeout(resolve, 20)); });
  const bell = host.querySelector<HTMLButtonElement>('button[aria-label="Notifications, 0 unread"]'); assert(bell);
  await act(async () => bell.click());
  const row = document.querySelector<HTMLElement>("li.notice-row"); assert(row);
  assert.equal(row.querySelector(".notice-count")?.textContent, "213 times213", "the count is a badge beside a one-line title");
  assert.equal(row.querySelector(".notice-title")?.textContent, "Storage needs attention", "a storage notice leads with its title");
  assert.ok(row.querySelector("button.notice-main") === null, "a storage notice is not a button");
  assert.equal(row.querySelector(".notice-detail")?.textContent, "Relay made a fresh backup.");
  assert.equal(new URLSearchParams(location.search).get("settings"), null);
  assert.ok(row.querySelector('button[aria-label="Clear notification"]'), "it can be dismissed");
  assert.equal(document.body.textContent?.includes(notificationTargetUnavailable()), false);
});

it("admits a canonical Separations historical target while Person Lookup and Separations are both served", async () => {
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  const { host, reads, sources } = await mount(false, true);
  assert.equal(sources["person-lookup"], "served");
  assert.equal(sources.separations, "served");
  assert.deepEqual(reads, [FIXTURE_DAY_WIRE.day]);
  assert.equal(new URLSearchParams(location.search).get("run"), FIXTURE_IDS.failedRun);
  assert.equal(parseRoute(location.search).view?.workflow, "separations");
  assert.equal(parseRoute(location.search).view?.preview, null);
  assert.equal(host.textContent?.includes(notificationTargetUnavailable()), false);
});
it("refreshes the destination inbox after a delayed cross-day mark-read settles", async () => {
  const { app } = createFixtureBff();
  const runId = RunIdSchema.parse(FIXTURE_IDS.failedRun), notificationId = "00000000-0000-4000-8000-000000000111";
  let rows = NotificationWireSchema.array().parse([{ kind: "notification", notificationId, actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), trigger: "failed", readState: "unread", state: "unread", severity: "error", title: "Delayed read", occurredAt: "2026-08-03T17:00:00Z", revision: 1, context: { state: "available", subject: "Historical subject", workflow: "Person Lookup" }, sourceEvent: { state: "available", kind: "run-failed" }, link: { kind: "run", runId } }]);
  let commit = () => {};
  const delayed = new Promise<void>(resolve => { commit = resolve; });
  let writes = 0;
  const days: string[] = [];
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/v1/notifications") return Response.json(rows);
    if (path.endsWith("/target")) return Response.json({ kind: "run", runId, day: FIXTURE_DAY_WIRE.day });
    if (path === "/api/v1/commands") {
      const body = init?.body; if (typeof body !== "string") throw new Error("command body must be JSON text");
      const command = NotificationCommandRequestSchema.parse(JSON.parse(body)); writes++;
      await delayed;
      rows = NotificationWireSchema.array().parse(rows.map(row => ({ ...row, revision: 2, state: "read", readState: "read" })));
      return Response.json({ state: "applied", commandId: command.commandId, affectedTargets: [{ family: "notification", notificationId }],
        notificationReceipt: { actorId: command.target.actorId, changes: [{ notificationId, revision: 2 }] } });
    }
    return app.request(url, init);
  } });
  const client = { ...transport,
    dashboardDay: async (day: string) => ({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day) }),
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
      days.push(input.day); input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day) }); serveNotificationList(input.rows, rows); serveReadyNotificationStatus(input.rows); input.onState({ state: "live" }); return { select() {}, close() {} };
    },
  };
  window.history.replaceState(null, "", "/?day=2026-08-02");
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: () => PRODUCT_WORKFLOW_COMPOSITION }) })); await new Promise(resolve => setTimeout(resolve, 20)); });
  const bell = host.querySelector<HTMLButtonElement>('button[aria-label="Notifications, 1 unread"]'); assert(bell);
  await act(async () => bell.click());
  const open = document.querySelector<HTMLButtonElement>("button.notice-main"); assert(open);
  await act(async () => { open.click(); await new Promise(resolve => setTimeout(resolve, 30)); });
  assert.equal(new URLSearchParams(location.search).get("day"), FIXTURE_DAY_WIRE.day);
  assert.equal(writes, 1); assert.deepEqual(days, ["2026-08-02", FIXTURE_DAY_WIRE.day]);
  assert(host.querySelector('button[aria-label="Notifications, 1 unread"]'));
  const before = days.length;
  await act(async () => { commit(); await new Promise(resolve => setTimeout(resolve, 30)); });
  assert(days.length > before, "settlement must read current destination authority");
  const read = host.querySelector<HTMLButtonElement>('button[aria-label="Notifications, 0 unread"]'); assert(read, "the bell count follows the read");
  await act(async () => read.click());
  assert(rowAction("Historical subject", "Mark as unread"));
  assert.equal(writes, 1);
});
