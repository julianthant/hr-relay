import assert from "node:assert/strict";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { DashboardApp } from "../../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { PRODUCT_WORKFLOW_COMPOSITION, workflowComposition, type WorkflowSourcePolicy } from "../../../../src/dashboard/app/workflow-sources.js";
import { FIXTURE_DAY_WIRE } from "./mock-world/fixture-queue.js";
import { FIXTURE_IDS } from "../../fixtures/dashboard/fixture-queue.js";
import { serveNotificationList, streamingRunPanel } from "./serve-run-panel.js";
import { createFixtureBff } from "./fixture-bff.js";
import { ActorIdSchema, ErrorCodeSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { LocalDateSchema } from "../../../../src/rules/identity/ids.js";
import type { PersonPreferencesOwner } from "../../../../src/dashboard/state/person-preferences-model.js";
import type { NotificationDestination } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { notificationTargetRow } from "../../fixtures/dashboard/notification-target-row.js";
import { loadLazyPages } from "./lazy-pages.js";

export function rowAction(title: string, label: string): HTMLButtonElement {
  const row = [...document.querySelectorAll<HTMLElement>("li.notice-row")].find(item => item.querySelector(".notice-title")?.textContent === title);
  assert(row, title);
  const found = row.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert(found, label);
  return found;
}

type Intercept = (path: string, respond: () => Promise<Response>, init?: RequestInit) => Promise<Response>;

async function editSettings(beforeEdit?: () => void) {
  await loadLazyPages();
  const input = document.querySelector<HTMLInputElement>('[data-settings-path="annualDates.FY2027.jobEndDate"] input[type="date"]');
  assert(input);
  const value = input.value === "2027-06-29" ? "2027-06-28" : "2027-06-29";
  beforeEdit?.();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  assert.equal(input.value, value);
  return { input, value };
}

type RequestTarget = { target?: NotificationDestination; linkRunId?: string | undefined };

function inboxClient(requested: RequestTarget, missing: boolean, mixed: boolean, intercept?: Intercept) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) =>
    intercept === undefined ? app.request(url, init) : intercept(new URL(url).pathname, async () => app.request(url, init), init) });
  const reads: string[] = [];
  const dayRows = FIXTURE_DAY_WIRE.queueSurfaces.map(row => mixed && row.runId === FIXTURE_IDS.failedRun ? QueueSurfaceWireSchema.parse({ ...row, workflowId: "separations" }) : row);
  const target = requested.target;
  assert(target && (target.kind === "run" || target.kind === "failure" || target.kind === "command-result" || target.kind === "bulk-result"));
  const notification = notificationTargetRow(target, mixed, requested.linkRunId);
  let store: Parameters<typeof serveNotificationList>[0];
  const client = { ...transport,
    notificationTarget: async () => requested.linkRunId !== undefined && target.kind === "run" ? { ...target, linkedRunId: RunIdSchema.parse(requested.linkRunId) } : target,
    bootstrap: async () => {
      const boot = await transport.bootstrap();
      return mixed ? { ...boot,
        workflows: [...boot.workflows, WorkflowBootstrapPrimitiveSchema.parse({ ...boot.workflows[0], id: "separations", code: "sep", label: "Separations" })] } : boot;
    },
    runDetail: async (id: string) => {
      const detail = await transport.runDetail(id);
      return mixed && id === FIXTURE_IDS.failedRun ? RunDetailWireSchema.parse({ ...detail,
        header: { ...detail.header, workflowId: "separations" } }) : detail;
    },
    dashboardDay: async (day: string) => {
      reads.push(day);
      return { ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), queueSurfaces: missing ? [] : dayRows };
    },
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
      input.onDay({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(input.day), queueSurfaces: dayRows });
      store = input.rows;
      serveNotificationList(store, [notification]);
      input.onState({ state: "live" });
      return streamingRunPanel(input, client);
    },
  };
  const refreshInbox = (rows: Parameters<typeof serveNotificationList>[1]) => {
    assert(store);
    serveNotificationList(store, rows);
  };
  const refuseInboxStatus = () => {
    assert(store);
    store.apply([{ model: "notification-status", key: ActorIdSchema.parse("local-operator"),
      value: { state: "unavailable", error: { state: "error", code: ErrorCodeSchema.parse("DASHBOARD_READ_FAILED"), message: "Synthetic read failure", retryable: true } } }]);
  };
  return { client, reads, refreshInbox, refuseInboxStatus };
}

export function notificationMounts(createHost: () => { host: HTMLElement; root: Root }, beforeSettingsEdit?: () => void, previewPreferences?: PersonPreferencesOwner) {
  const requested: RequestTarget = {};
  async function mountInbox(missing: boolean, mixed: boolean, view?: Readonly<Record<string, string>> | "settings", intercept?: Intercept) {
    const sources: WorkflowSourcePolicy = PRODUCT_WORKFLOW_COMPOSITION.sources;
    const { client, reads, refreshInbox, refuseInboxStatus } = inboxClient(requested, missing, mixed, intercept);
    const query = view === "settings" ? "&settings=general" : view ? `&view=${encodeURIComponent(JSON.stringify(view))}` : "";
    window.history.replaceState(null, "", `/?day=2026-08-02${query}`);
    if (view === "settings") {
      window.history.replaceState({ hrDashboardRouteCursor: 0 }, "", "/?day=2026-08-02");
      window.history.pushState({ hrDashboardRouteCursor: 1 }, "", `/?day=2026-08-02${query}`);
    }
    const { host, root } = createHost();
    const dashboard = { workflowComposition: () => workflowComposition(sources), ...(previewPreferences === undefined ? {} : { previewPreferences }) };
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, dashboard) })));
    const draft = view === "settings" ? await editSettings(beforeSettingsEdit) : undefined;
    const bell = document.querySelector<HTMLButtonElement>('button[aria-label^="Notifications,"]');
    assert(bell);
    await act(async () => bell.click());
    const targetButton = document.querySelector<HTMLButtonElement>("button.notice-main");
    assert(targetButton);
    return { host, reads, sources, bell, targetButton, draft, refreshInbox, refuseInboxStatus };
  }

  async function mount(missing = false, mixed = false, view?: Readonly<Record<string, string>>) {
    const mounted = await mountInbox(missing, mixed, view);
    await act(async () => {
      mounted.targetButton.click();
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    return mounted;
  }
  return { requested, mountInbox, mount };
}
