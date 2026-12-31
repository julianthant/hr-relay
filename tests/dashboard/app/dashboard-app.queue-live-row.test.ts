// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { movePointer } from "../../support/helpers/dashboard/queue-sections-fixtures.js";

const drawn = vi.hoisted((): string[] => []);
vi.mock("../../../src/dashboard/surfaces/queue/queue-row.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/surfaces/queue/queue-row.js")>();
  return { ...actual, QueueRow: (props: Parameters<typeof actual.QueueRow>[0]) => {
    drawn.push(String(props.surface.runId));
    return actual.QueueRow(props);
  } };
});

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const DAY: DashboardDayWire = { ...FIXTURE_DAY_WIRE,
  attemptHistory: FIXTURE_DAY_WIRE.queueSurfaces.map(({ runId, startedAt, endedAt }) => ({ runId, startedAt, endedAt })) };

async function openQueue(): Promise<(day: DashboardDayWire) => Promise<void>> {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  let deliver: ((day: DashboardDayWire) => void) | undefined;
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    if (input.day === DAY.day) deliver = day => { input.onDay(day); };
    queueMicrotask(() => {
      input.onDay(DAY);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${DAY.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  await vi.waitFor(() => assert(new Set(drawn).size > 1));
  await act(async () => vi.dynamicImportSettled());
  return async day => {
    assert(deliver);
    const send = deliver;
    await act(async () => send(day));
  };
}

it("draws only the row of the run a live update changed, and no row while the pointer moves over the list", async () => {
  const deliver = await openQueue();
  const target = drawn[0];
  drawn.length = 0;
  await deliver({ ...DAY, queueSurfaces: DAY.queueSurfaces.map(row =>
    String(row.runId) === target ? { ...row, liveMessage: { state: "present" as const, value: "Reading the changed page" } } : row) });
  assert.deepEqual([...new Set(drawn)], [target]);

  drawn.length = 0;
  const facts = { state: "present" as const, value: [{ label: "Department", value: "Library", groupable: true as const }] };
  await deliver({ ...DAY, queueSurfaces: DAY.queueSurfaces.map(row => String(row.runId) === target ? { ...row, facts } : row) });
  assert.deepEqual([...new Set(drawn)], [target]);

  drawn.length = 0;
  await movePointer(document, "pointerover");
  for (const row of document.querySelectorAll("[data-queue-body]")) await act(async () => {
    row.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    row.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
  });
  assert.deepEqual(drawn, []);
});
