// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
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
  const { host, close } = await mountApp({ applicationLifecycle: async () => { throw new DashboardClientError({ kind: "network", message: "lifecycle down" }); } });
  try {
    const text = host.ownerDocument.body.textContent ?? "";
    assert.ok(text.includes("Reopen the app to pause or quit Relay"));
    assert.ok([...host.querySelectorAll("[data-notice]")].some(row => row.textContent === "Reopen the app to pause or quit Relay"));
    assert.ok(!text.includes("Could not reach Relay"));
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
