// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState, type ReactNode } from "react";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { DashboardAccessContext } from "../../../src/dashboard/state/client-context-model.js";
import { DASHBOARD_MAIN_REGION_ID } from "../../../src/dashboard/surfaces/settings/settings-model.js";
import { EnvironmentLabel } from "../../../src/dashboard/app/environment-label.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import type { DashboardEnvironment } from "../../../src/models/dashboard/environment.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { AssistantHistoryResultSchema } from "../../../src/models/dashboard/assistant.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createFixtureBff } from "../../support/helpers/dashboard/served-fixtures/fixture-bff.js";
import { servedLogsComposition } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { serveNotificationList, serveReadyNotificationStatus, streamingRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { assistantHistoryServer } from "../../support/helpers/dashboard/assistant-history-server.js";
import { assistantOpen } from "../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { loadLazyPages } from "../../support/helpers/dashboard/lazy-pages.js";

const mounted = createDashboardAppMount();
const INSTALLED = { kind: "installed", profile: "development" } as const;

afterEach(async () => {
  await mounted.dispose();
  assistantOpen.set(false);
  vi.restoreAllMocks();
});

async function mount(
  environment: () => Promise<DashboardEnvironment>,
  history?: ReturnType<typeof assistantHistoryServer>,
  accessWrapper?: (dashboard: ReactNode) => ReactNode,
  day = FIXTURE_DAY_WIRE,
) {
  const { app } = createFixtureBff();
  if (history === undefined) {
    const seeded = await app.request("/api/v1/assistant/history", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ operation: "create", conversationId: "33333333-3333-4333-8333-333333333333", title: "Synthetic saved chat" }),
    });
    assert.equal(seeded.ok, true);
    assert.equal(AssistantHistoryResultSchema.parse(await seeded.json()).state, "saved");
  }
  const writes: string[] = [];
  const fixture = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    if (["POST", "DELETE", "PATCH", "PUT"].includes(init?.method ?? "GET")) {
      writes.push(new URL(url).pathname);
      return Response.json({ code: "FIXTURE_UNAVAILABLE" }, { status: 503 });
    }
    return app.request(url, init);
  } });
  const client = { ...fixture, ...(history === undefined ? {} : {
    assistantHistory: history.client.assistantHistory.bind(history.client), assistantConversation: history.client.assistantConversation.bind(history.client),
    assistantHistoryWrite: async () => {
      writes.push("/api/v1/assistant/history");
      throw new Error("unexpected sample history write");
    },
    assistantModelPreference: async () => ({ ...await fixture.assistantModelPreference!(), profileId: history.profileId }),
  }), environment, subscribeDay(input: Parameters<typeof fixture.subscribeDay>[0]) {
    input.onDay(DashboardDayWireSchema.parse({ ...day, queueSurfaces: day.queueSurfaces.map(row => row.runId !== FIXTURE_IDS.runningRun ? row : {
      ...row,
      ...(accessWrapper === undefined ? {} : { runNumber: { state: "absent", reason: "Unnumbered synthetic run" } }),
      actions: [...row.actions.filter(action => action.key !== "pause" && (accessWrapper === undefined || action.key !== "rename")), { kind: "command", key: "pause", command: "pause", label: "Pause", expectedVersion: row.rowRevision,
        intent: "neutral", placement: ["footer"], icon: "pause",
        ...(accessWrapper === undefined ? {} : { confirm: { title: "Pause this run", confirmLabel: "Confirm pause", tone: "neutral" } }),
      }, ...(accessWrapper === undefined ? [] : [{
        kind: "command", key: "rename", command: "rename", label: "Rename run", expectedVersion: row.rowRevision,
        intent: "neutral", placement: ["footer"], icon: "rename",
      }])],
    }) }));
    serveNotificationList(input.rows, [NotificationWireSchema.parse({ kind: "notification", notificationId: "00000000-0000-4000-8000-000000000111",
      actorId: "local-operator", channel: "ping", count: 1, publicationId: "a".repeat(64), trigger: "failed", readState: "unread", state: "unread",
      severity: "error", title: "Synthetic notice", occurredAt: "2026-08-03T17:00:00Z", revision: 1,
      context: { state: "available", subject: "Synthetic subject", workflow: "Person Lookup" }, sourceEvent: { state: "available", kind: "run-failed" },
      link: { kind: "run", runId: FIXTURE_IDS.runningRun },
    })]);
    serveReadyNotificationStatus(input.rows);
    input.onState({ state: "live" });
    return streamingRunPanel(input, fixture);
  }, notificationTarget: async () => ({ kind: "run" as const, runId: RunIdSchema.parse(FIXTURE_IDS.runningRun), day: FIXTURE_DAY_WIRE.day }) };
  window.history.replaceState(null, "", `?day=${FIXTURE_DAY_WIRE.day}`);
  const dashboard = createElement(DashboardApp, { workflowComposition: served => {
    const composition = servedLogsComposition(served);
    return { ...composition, harness: { ...composition.harness, useInbox: undefined } };
  } });
  await mounted.mountSurface(client, createElement(EnvironmentLabel, null, accessWrapper?.(dashboard) ?? dashboard));
  await loadLazyPages();
  await vi.waitFor(() => assert.ok(document.querySelector(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"]`)));
  return writes;
}

function button(label: string): HTMLButtonElement {
  const node = [...document.querySelectorAll("button")].find(node => node.getAttribute("aria-label") === label || node.textContent?.trim() === label);
  assert.ok(node, label);
  return node;
}

async function click(node: HTMLElement) {
  await act(async () => node.click());
}

it("keeps queue and notification navigation local in a sample with all writes blocked", async () => {
  const writes = await mount(async () => ({ ...INSTALLED, scenario: "everyday" }));
  const row = document.querySelector(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"]`);
  assert.ok(row);
  const pause = row.querySelector<HTMLButtonElement>('button[aria-label="Pause"]');
  assert.ok(pause);
  assert.ok(pause.disabled);
  await click(pause);
  assert.doesNotMatch(document.querySelector('[aria-label="Queue header"]')?.textContent ?? "", /Read-only/u);
  const bell = document.querySelector<HTMLButtonElement>('button[aria-label="Notifications, 1 unread"]');
  assert.ok(bell);
  await click(bell);
  for (const label of ["Mark all read", "Erase", "Clear all"]) {
    const control = button(label);
    assert.ok(control.disabled, label);
    await click(control);
  }
  const notice = document.querySelector<HTMLButtonElement>("button.notice-main");
  assert.ok(notice);
  assert.equal(notice.disabled, false);
  await click(notice);
  await vi.waitFor(() => assert.match(window.location.search, new RegExp(FIXTURE_IDS.runningRun)));
  assert.deepEqual(writes, []);
});

it("leaves queue controls blocked until an installed environment recovers", async () => {
  const pending = Promise.withResolvers<DashboardEnvironment>();
  let reads = 0;
  const writes = await mount(() => ++reads === 1 ? pending.promise : Promise.resolve(INSTALLED));
  const pause = () => {
    const node = document.querySelector<HTMLButtonElement>(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"] button[aria-label="Pause"]`);
    assert.ok(node);
    return node;
  };
  const count = (node: Element | null) => node?.textContent?.match(/Dashboard environment is unavailable\./gu)?.length ?? 0;
  const sentences = () => count(document.body) - count(document.querySelector("#hub-shell-assistant[hidden]"));
  assert.ok(pause().disabled);
  assert.equal(sentences(), 0, "loading is not a failure");
  assert.equal(writes.length, 0);
  await act(async () => pending.reject(new DashboardClientError({ kind: "network", message: "Synthetic environment failure" })));
  assert.ok(pause().disabled);
  assert.equal(sentences(), 1);
  const alert = [...document.querySelectorAll('[role="alert"]')].find(node => node.textContent?.includes("Dashboard environment is unavailable."));
  assert.ok(alert);
  const retry = alert.querySelector<HTMLButtonElement>("button");
  assert.ok(retry);
  await click(retry);
  await vi.waitFor(() => assert.equal(pause().disabled, false));
  assert.equal(sentences(), 0);
  await click(pause());
  await vi.waitFor(() => assert.ok(writes.some(path => path.includes("command"))));
});

it("keeps the Assistant locked without a notice while the environment is still loading", async () => {
  const writes = await mount(() => Promise.withResolvers<DashboardEnvironment>().promise);
  const launcher = document.querySelector<HTMLButtonElement>("[data-assistant-launcher]");
  assert.ok(launcher);
  await click(launcher);
  const panel = await vi.waitFor(() => {
    const node = document.querySelector("#hub-panel-assistant");
    assert.ok(node);
    assert.ok(node.querySelector("textarea"));
    return node;
  });
  assert.ok(panel.querySelector("textarea")?.disabled);
  assert.ok(button("New chat").disabled);
  assert.doesNotMatch(panel.textContent ?? "", /still loading|unavailable|read-only|Open Settings/iu);
  assert.deepEqual(writes, []);
});

it("keeps existing Assistant history navigable without creating, selecting or editing durable history", async () => {
  let now = Date.now();
  const history = assistantHistoryServer(undefined, () => new Date(now).toISOString());
  try {
    const first = "11111111-1111-4111-8111-111111111111";
    const second = "22222222-2222-4222-8222-222222222222";
    await history.client.assistantHistoryWrite({ operation: "create", conversationId: first, title: "Synthetic first chat" });
    now += 1;
    await history.client.assistantHistoryWrite({ operation: "create", conversationId: second, title: "Synthetic second chat" });
    const before = await history.client.assistantHistory();
    const writes = await mount(async () => ({ ...INSTALLED, scenario: "everyday" }), history);
    const launcher = document.querySelector<HTMLButtonElement>("[data-assistant-launcher]");
    assert.ok(launcher);
    await click(launcher);
    await vi.waitFor(() => {
      assert.ok(document.querySelector("#hub-panel-assistant textarea"));
      assert.equal(document.querySelector(".hub-chat-title")?.textContent, "Synthetic second chat");
    });
    assert.ok(button("New chat").disabled);
    const composer = document.querySelector<HTMLTextAreaElement>("#hub-panel-assistant textarea");
    assert.ok(composer?.disabled);
    const reason = [...document.querySelectorAll("#hub-panel-assistant .sr-only")].map(node => node.textContent);
    assert.ok(reason.includes("Sample dashboard is read-only."));
    assert.doesNotMatch(document.querySelector("#hub-panel-assistant")?.textContent ?? "", /Open Settings/u);
    await click(button("History"));
    const row = [...document.querySelectorAll<HTMLButtonElement>(".hub-chat-open")].find(node => node.textContent?.includes("Synthetic first chat"));
    assert.ok(row);
    assert.ok(button("Rename chat Synthetic first chat").disabled);
    assert.ok(button("Delete chat Synthetic first chat").disabled);
    await act(async () => row.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })));
    assert.ok(document.querySelector('[role="dialog"]') === null);
    await click(row);
    await vi.waitFor(() => assert.equal(document.querySelector(".hub-chat-title")?.textContent, "Synthetic first chat"));
    assert.equal(before.selectedId, second);
    assert.deepEqual(await history.client.assistantHistory(), before);
    assert.deepEqual(writes, []);
  } finally {
    await mounted.dispose();
    history.close();
  }
});

function renameField(dialog: HTMLElement): HTMLInputElement {
  const field = dialog.querySelector("input");
  assert.ok(field);
  return field;
}

async function fillName(field: HTMLInputElement, name: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.bind(field);
  assert.ok(setter);
  await act(async () => {
    setter(name);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function runActionButton(label: string): HTMLButtonElement {
  const row = document.querySelector(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"]`);
  const control = [...(row?.querySelectorAll("button") ?? [])].find(node => node.getAttribute("aria-label") === label);
  assert.ok(control, label);
  return control;
}

async function openRunDialog(triggerLabel: string, focus: "button" | "row" = "button") {
  const trigger = runActionButton(triggerLabel);
  assert.equal(trigger.disabled, false);
  const origin = focus === "row" ? trigger.closest("[data-demo-row-id]")?.querySelector<HTMLElement>("[data-queue-open]") : trigger;
  assert.ok(origin);
  await act(async () => origin.focus());
  assert.ok(document.activeElement === origin);
  await click(trigger);
  return vi.waitFor(() => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    assert.ok(dialog);
    return dialog;
  });
}

it.each([
  { trigger: "Pause", submit: "Confirm pause", rename: false },
  { trigger: "Rename run", submit: "Save the name", rename: true },
])("dismisses the $trigger dialog on access loss and requires a fresh action after recovery", async ({ trigger, submit, rename }) => {
  const recovery = Promise.withResolvers<"installed">();
  let revoke: (() => void) | undefined;
  function Access({ children }: { children: ReactNode }) {
    const [value, setValue] = useState<"installed" | "unavailable">("installed");
    revoke = () => {
      setValue("unavailable");
      void recovery.promise.then(setValue);
    };
    return createElement(DashboardAccessContext.Provider, { value }, children);
  }
  const writes = await mount(async () => INSTALLED, undefined, dashboard => createElement(Access, { children: dashboard }));
  const dialog = await openRunDialog(trigger);
  const original = rename ? renameField(dialog).value : undefined;
  if (rename) {
    const field = renameField(dialog);
    const surface = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.runningRun);
    assert.ok(surface);
    assert.equal(field.placeholder, surface.title);
    assert.doesNotMatch(dialog.textContent ?? "", /#\s*\d/u);
    assert.equal(field.value, "");
    assert.equal(button(submit).disabled, true);
    assert.doesNotMatch(dialog.textContent ?? "", /Type a name for this run/u);
    await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.match(dialog.textContent ?? "", /Type a name for this run/u);
    const help = button("What a name does");
    assert.ok(dialog.contains(help));
    await click(help);
    assert.match(dialog.textContent ?? "", /Only changes the name shown in Relay\./u);
    await fillName(field, "Abandoned rename");
  }
  const staleSubmit = button(submit);
  assert.equal(staleSubmit.disabled, false);
  assert.ok(revoke);
  await act(async () => revoke?.());
  assert.ok(runActionButton(trigger).disabled);
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  await click(staleSubmit);
  await vi.waitFor(() => assert.equal(document.activeElement === document.getElementById(DASHBOARD_MAIN_REGION_ID), true));

  await act(async () => {
    recovery.resolve("installed");
    await recovery.promise;
  });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  await click(staleSubmit);
  assert.deepEqual([...writes], []);
  const fresh = await openRunDialog(trigger);
  if (rename) {
    assert.equal(renameField(fresh).value, original);
    await fillName(renameField(fresh), "Fresh rename");
  }
  assert.deepEqual([...writes], []);
  await click(button(submit));
  await vi.waitFor(() => assert.equal(writes.filter(path => path.includes("command")).length, 1));
});

it.each([
  { trigger: "Pause", submit: "Confirm pause", rename: false },
  { trigger: "Rename run", submit: "Save the name", rename: true },
])("dismisses $trigger opened with row focus on access loss and requires a fresh action after recovery", async ({ trigger, submit, rename }) => {
  const recovery = Promise.withResolvers<"installed">();
  let revoke: (() => void) | undefined;
  function Access({ children }: { children: ReactNode }) {
    const [value, setValue] = useState<"installed" | "unavailable">("installed");
    revoke = () => {
      setValue("unavailable");
      void recovery.promise.then(setValue);
    };
    return createElement(DashboardAccessContext.Provider, { value }, children);
  }
  const writes = await mount(async () => INSTALLED, undefined, dashboard => createElement(Access, { children: dashboard }));
  const dialog = await openRunDialog(trigger, "row");
  const original = rename ? renameField(dialog).value : undefined;
  if (rename) await fillName(renameField(dialog), "Abandoned rename");
  const staleSubmit = button(submit);
  assert.equal(staleSubmit.disabled, false);
  assert.ok(revoke);
  await act(async () => revoke?.());
  assert.ok(runActionButton(trigger).disabled);
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  await click(staleSubmit);
  assert.deepEqual([...writes], []);
  await vi.waitFor(() => assert.equal(document.activeElement === document.getElementById(DASHBOARD_MAIN_REGION_ID), true));

  await act(async () => {
    recovery.resolve("installed");
    await recovery.promise;
  });
  assert.equal(document.querySelector('[role="dialog"]') === null, true);
  await click(staleSubmit);
  assert.deepEqual([...writes], []);
  const fresh = await openRunDialog(trigger);
  if (rename) {
    assert.equal(renameField(fresh).value, original);
    await fillName(renameField(fresh), "Fresh rename");
  }
  assert.deepEqual([...writes], []);
  await click(button(submit));
  await vi.waitFor(() => assert.equal(writes.filter(path => path.includes("command")).length, 1));
});

const rerunSource = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.failedRun);
assert.ok(rerunSource);
const RERUN_LINK = { runId: rerunSource.runId, expectedVersion: rerunSource.rowRevision, traceId: rerunSource.traceId };

function rerunSubtitle(): string | null | undefined {
  const described = document.querySelector('[role="dialog"]')?.getAttribute("aria-describedby");
  return described ? document.getElementById(described)?.textContent : undefined;
}

function linkedView(): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(JSON.parse(new URLSearchParams(window.location.search).get("view") ?? "null"));
}

const startRequests = (writes: readonly string[]) => writes.filter(path => /commands|start-plans/u.test(path));

it.each(["failed", "interrupted", "done"] as const)("never shows a queued event under Rerun of a %s source or puts it in the link", async status => {
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
    row.runId === rerunSource.runId ? { ...row, status, title: "Run queued" } : row) });
  const writes = await mount(async () => ({ ...INSTALLED, scenario: "everyday" }), undefined, undefined, day);
  const row = document.querySelector(`[data-demo-row-id="${rerunSource.runId}"]`);
  assert.match(row?.textContent ?? "", /Run queued/u);
  const trigger = row?.querySelector<HTMLButtonElement>('button[aria-label="Rerun"]');
  assert.ok(trigger);
  await click(trigger);
  await vi.waitFor(() => assert.equal(rerunSubtitle(), "Person Lookup"));
  assert.deepEqual(linkedView().launchRerun, RERUN_LINK);
  assert.deepEqual(startRequests(writes), []);
});

it.each([
  { link: "the served run", source: {}, subtitle: "Person Lookup · EID 10555001" },
  { link: "a run that has changed", source: { expectedVersion: rerunSource.rowRevision + 1 }, subtitle: "Person Lookup" },
  { link: "another trace", source: { traceId: "another-trace" }, subtitle: "Person Lookup" },
  { link: "a run outside the Queue", source: { runId: "00000000-0000-4000-8000-00000000abcd" }, subtitle: "Person Lookup" },
])("names a Rerun link to $link from the Queue and ignores its old label", async ({ source, subtitle }) => {
  const writes = await mount(async () => ({ ...INSTALLED, scenario: "everyday" }));
  const view = JSON.stringify({ launchRerun: { ...RERUN_LINK, ...source, label: "Example, Robin · Run queued" } });
  await act(async () => {
    window.history.pushState({ hrDashboardRouteCursor: 1 }, "", `?${new URLSearchParams({ day: FIXTURE_DAY_WIRE.day, start: "1", view }).toString()}`);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await vi.waitFor(() => assert.equal(rerunSubtitle(), subtitle));
  assert.doesNotMatch(document.querySelector('[role="dialog"]')?.textContent ?? "", /Example, Robin|Run queued/u);
  assert.deepEqual(startRequests(writes), []);
});
