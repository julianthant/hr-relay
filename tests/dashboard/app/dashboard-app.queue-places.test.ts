// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { DashboardDayWireSchema } from "../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { movePointer } from "../../support/helpers/dashboard/queue-sections-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const day = FIXTURE_DAY_WIRE;
const ENDED = DashboardDayWireSchema.parse({ ...day, projectionGeneration: day.projectionGeneration + 1, queueSurfaces: day.queueSurfaces.map(row => row.runId === FIXTURE_IDS.runningRun
  ? { ...row, status: "done", endedAt: { state: "present", value: "2026-08-03T17:05:00.000Z" }, rowRevision: row.rowRevision + 1, actions: [] } : row) });

function bandOf(runId: string): string | undefined {
  const drawn = [...document.querySelectorAll<HTMLElement>("[data-queue-band], [data-demo-row-id]")];
  const row = drawn.findIndex(node => node.dataset.demoRowId === runId);
  return drawn.slice(0, row).findLast(node => node.dataset.queueBand !== undefined)?.dataset.queueBand;
}

it("draws the Queue in its own order again once a list key moves the selection", async () => {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  let push: ((next: typeof day) => void) | undefined;
  const client: DashboardClient = { ...transport, subscribeDay(input) {
    push = next => { input.onDay(next); };
    push(day);
    input.onState({ state: "live" });
    return { select() {}, close() {} };
  } };
  window.history.replaceState(null, "", `/?day=${day.day}&run=${FIXTURE_IDS.runningRun}&section=logs`);
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
  await act(async () => vi.dynamicImportSettled());
  await vi.waitFor(() => assert.equal(bandOf(FIXTURE_IDS.runningRun), "active"));
  await movePointer(host, "pointerover");
  await act(async () => push?.(ENDED));
  await vi.waitFor(() => assert.ok(document.querySelector(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"] [data-queue-mark="verifiedDone"]`)));
  assert.equal(bandOf(FIXTURE_IDS.runningRun), "active");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
  await vi.waitFor(() => assert.notEqual(new URLSearchParams(window.location.search).get("run"), FIXTURE_IDS.runningRun));
  assert.equal(bandOf(FIXTURE_IDS.runningRun), "finished");
});
