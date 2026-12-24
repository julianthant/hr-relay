// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { DashboardDayWireSchema, QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  await vi.dynamicImportSettled();
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

function dayWithPeople() {
  const source = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
  assert.ok(source?.surfaceKind === "operation");
  const [saved, filing, blocked] = source.memberRunIds;
  assert.ok(saved && filing && blocked);
  const link = { partitionDay: FIXTURE_DAY_WIRE.day, panelKind: "member", section: "logs" };
  const current = { ...link, runId: filing, workflowId: "onbase", label: "OnBase Emergency Contact", status: "running", attempt: 1, version: 1 };
  const person = (page: number, runId: string, status: string, state: string) => ({ kind: "record",
    record: { runId: source.runId, recordId: `${"a".repeat(64)}#emergency-contact#${String(page)}` }, title: `Example, Person ${String(page)}`,
    status, statusLabel: status === "done" ? "Saved" : "Blocked", childRunIds: [runId, filing], filing: { state, current },
    target: { ...link, runId, workflowId: "emergency-contact-member", label: "Emergency Contact", status } });
  const parent = QueueSurfaceWireSchema.parse({ ...source, recordMembers: { runIds: source.memberRunIds,
    members: [person(1, saved, "done", "review"), person(2, blocked, "blocked", "retrying")] } });
  const members = FIXTURE_DAY_WIRE.queueSurfaces.filter(row => source.memberRunIds.includes(row.runId));
  return { filing, blocked, day: DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, queueSurfaces: [parent, ...members], attemptHistory: undefined }) };
}

const openedRun = () => new URLSearchParams(window.location.search).get("run");
const line = (page: number) => document.querySelector<HTMLElement>(`tr[data-queue-record-id$="#${String(page)}"]`);
const press = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

it("opens the same run for a person by click and by the list keys", async () => {
  const { day, filing, blocked } = dayWithPeople();
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    queueMicrotask(() => {
      input.onDay(day);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${day.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  await vi.waitFor(() => assert.ok(line(1) && line(2)));

  await act(async () => line(1)?.click());
  await vi.waitFor(() => assert.equal(openedRun(), filing));
  await act(async () => line(2)?.click());
  await vi.waitFor(() => assert.equal(openedRun(), blocked));
  await press("k");
  await vi.waitFor(() => assert.equal(openedRun(), filing));
  await press("j");
  await vi.waitFor(() => assert.equal(openedRun(), blocked));
});
