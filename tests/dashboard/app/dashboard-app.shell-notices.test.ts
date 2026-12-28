// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ConnectionNotices } from "../../../src/dashboard/app/connection-notices.js";
import { ToastProvider, Notice } from "../../../src/dashboard/ds/ui.js";
import { useRegisterModal } from "../../../src/dashboard/ds/primitives/overlay-model.js";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); window.history.replaceState(null, "", "/"); });

async function mountApp(override: Record<string, unknown>) {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client = { ...transport, ...override };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
  return { host, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it("a failed lifecycle read has its own notice and never claims Relay is unreachable", async () => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let unavailable = true;
  const { host, close } = await mountApp({
    applicationLifecycle: async () => {
      if (unavailable) throw new DashboardClientError({ kind: "network", message: "lifecycle down" });
      return { runtimeGeneration: 1, state: "ready", pause: "running", targets: [], update: "installer-unavailable" };
    },
  });
  const warning = "Reopen the app to pause or quit Relay";
  const cards = () => [...document.querySelectorAll<HTMLElement>('[data-ds-toast-viewport] [data-slot="toast"]:not([data-ending-style])')]
    .filter(card => card.textContent === warning);
  const refresh = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  try {
    assert.ok(host.ownerDocument.body.textContent?.includes(warning));
    assert.deepEqual(cards().map(card => [card.getAttribute("data-type"), card.getAttribute("role")]), [["warning", "status"]]);
    assert.ok(![...host.querySelectorAll("[data-notice]")].some(row => row.textContent === warning));
    assert.ok(!host.ownerDocument.body.textContent?.includes("Could not reach Relay"));
    await refresh();
    assert.equal(cards().length, 1);
    unavailable = false;
    await refresh();
    assert.equal(cards().length, 0);
    unavailable = true;
    await refresh();
    const [card] = cards();
    assert.ok(card);
    await act(async () => card.click());
    await refresh();
    assert.equal(cards().length, 0);
  } finally { await close(); }
});

it("an empty queue's Logs pane gives no select-a-run instruction", async () => {
  const empty = { ...FIXTURE_DAY_WIRE, queueSurfaces: [], statusCounts: [], workflowCounts: [], monthCounts: [] };
  const { host, close } = await mountApp({
    subscribeDay(input: { onDay: (day: unknown) => void; onState: (state: unknown) => void }) {
      input.onDay(empty); input.onState({ state: "live" });
      return { select() {}, close() {} };
    },
  });
  try {
    const text = host.ownerDocument.body.textContent ?? "";
    assert.ok(text.includes("No run open"));
    assert.ok(!text.includes("Select a run"));
  } finally { await close(); }
});

it("a sustained stream outage keeps one warning toast until recovery or a failed day replaces it", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  let stream: Parameters<DashboardClient["subscribeDay"]>[0] | undefined;
  const advance = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  };
  const warning = "Could not reach Relay, reconnecting";
  const notices = () => [...document.querySelectorAll('[data-slot="toast"]:not([data-ending-style])')]
    .filter(card => card.textContent === warning || card.textContent === "Reconnected")
    .map(card => [card.getAttribute("data-type"), card.getAttribute("role"), card.textContent]);
  try {
    const { host, close } = await mountApp({
      subscribeDay(input: Parameters<DashboardClient["subscribeDay"]>[0]) {
        stream = input;
        input.onDay(FIXTURE_DAY_WIRE);
        input.onState({ state: "live" });
        return { select() {}, close() {} };
      },
    });
    try {
      assert.ok(stream);
      const { onState } = stream;
      const focus = document.activeElement;
      await act(async () => onState({ state: "reconnecting" }));
      await advance(2000);
      assert.deepEqual(notices(), []);
      await advance(1000);
      assert.deepEqual(notices(), [["warning", "status", warning]]);
      assert.ok(![...host.querySelectorAll("[data-notice]")].some(row => row.textContent === warning));
      await advance(8000);
      assert.deepEqual(notices(), [["warning", "status", warning]]);
      assert.equal(document.activeElement === focus, true);
      await act(async () => onState({ state: "live" }));
      assert.deepEqual(notices(), [["success", "status", "Reconnected"]]);
      await advance(3000);
      assert.deepEqual(notices(), []);
      await act(async () => onState({ state: "reconnecting" }));
      await advance(3000);
      assert.deepEqual(notices(), [["warning", "status", warning]]);
      const error = new DashboardClientError({ kind: "network", message: "day unavailable" });
      await act(async () => onState({ state: "stopped", error }));
      assert.deepEqual(notices(), []);
      assert.ok(host.textContent?.includes("Could not load the queue"));
    } finally { await close(); }
  } finally { vi.useRealTimers(); }
});

function RegisteredModal() {
  useRegisterModal();
  return null;
}

it("keeps one reachable outage warning through stack pressure and ages recovery behind a modal", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const warning = "Could not reach Relay, reconnecting";
  const draw = async (ms: number, streamDown: boolean, modal: boolean, loaded = true) => {
    const frozenIso = new Date(ms).toISOString();
    await act(async () => root.render(createElement(ToastProvider, null,
      createElement(ConnectionNotices, { frozenIso, streamDown, dayFailed: false, lifecycleFailed: false }),
      modal && createElement(RegisteredModal),
      loaded && ["First", "Second", "Third"].map(title => createElement(Notice, { key: title, title, sticky: true, tone: "info" })))));
  };
  const active = () => [...host.querySelectorAll<HTMLElement>('[data-slot="toast"]:not([data-ending-style])')];
  const reachable = () => active().filter(card => !card.closest("[inert], [data-limited], [hidden]")).map(card => card.textContent);
  try {
    await draw(0, true, false, false);
    await draw(3000, true, false, false);
    const original = active().find(card => card.textContent === warning);
    assert.ok(original);
    await draw(4000, true, false);
    assert.deepEqual(reachable(), ["Third", "Second", warning]);
    await draw(5000, true, true);
    assert.deepEqual(reachable(), []);
    await draw(6000, true, false);
    assert.equal(active().find(card => card.textContent === warning) === original, true);
    assert.deepEqual(reachable(), ["Third", "Second", warning]);
    await act(async () => original.click());
    await draw(7000, true, true);
    await draw(8000, true, false);
    assert.deepEqual(active().map(card => card.textContent), ["Third", "Second", "First"]);
    await draw(9000, false, false);
    assert.equal(reachable()[0], "Reconnected");
    await draw(12000, true, true);
    await draw(15000, true, true);
    assert.deepEqual(reachable(), []);
    await draw(16000, false, true);
    assert.deepEqual(reachable(), []);
    await draw(18499, false, false);
    assert.deepEqual(reachable(), ["Reconnected", "Third", "Second"]);
    await draw(18500, false, false);
    assert.deepEqual(active().map(card => card.textContent), ["Third", "Second", "First"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
