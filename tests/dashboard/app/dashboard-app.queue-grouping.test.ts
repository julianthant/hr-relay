// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { parseRoute } from "../../../src/dashboard/app/navigation/url-state.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { createPersonPreferences } from "../../../src/dashboard/state/person-preferences-model.js";
import { ActionDescriptorWireSchema } from "../../../src/models/dashboard/actions.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { movePointer } from "../../support/helpers/dashboard/queue-sections-fixtures.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
Reflect.set(globalThis, "ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
Element.prototype.scrollIntoView = () => {};
let root: Root | undefined;
let push: ((day: DashboardDayWire) => void) | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const headings = () => [...document.querySelectorAll<HTMLElement>("[data-queue-band]")].map(node => node.dataset.queueBand ?? "");
const optionsButton = () => document.querySelector<HTMLElement>('.queue-header button[aria-label^="Options"]');
const menuItem = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith(text));

const groupingShown = async () => {
  await act(async () => { optionsButton()?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })); });
  return menuItem("Group by")?.querySelector(".queue-options-value")?.textContent;
};

async function openQueue(queueGroup: string, day: DashboardDayWire = FIXTURE_DAY_WIRE, queueFilter?: string[], previous?: DashboardDayWire): Promise<void> {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    push = next => { input.onDay(next); };
    queueMicrotask(() => {
      input.onDay(previous && previous.day === input.day ? previous : day);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${day.day}&view=${encodeURIComponent(JSON.stringify({ queueGroup, queueFilter }))}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  await vi.waitFor(() => assert(headings().length > 0));
}

const storedGrouping = () => parseRoute(window.location.search).view?.queueGroup;

it("opens the Queue with the grouping remembered in the address", async () => {
  await openQueue("started-by");
  assert(headings().every(key => key === "attention" || key.startsWith("value:")));
  assert.equal(await groupingShown(), "Started by");
});

it("groups by a fact the runs carry", async () => {
  const facts = { state: "present" as const, value: [{ label: "Department", value: "Library", groupable: true as const }] };
  await openQueue("fact:Department", { ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row => ({ ...row, facts })) });
  assert(headings().includes("value:Library"));
  assert(headings().every(key => key === "attention" || key === "value:Library"));
  assert.equal(await groupingShown(), "Department");
});

it("shows Status while no run has the remembered fact, and keeps the remembered choice", async () => {
  await openQueue("fact:Department");
  assert(headings().every(key => key !== "absent" && !key.startsWith("value:")));
  assert.equal(document.body.textContent?.includes("Invalid navigation link"), false);
  assert.equal(await groupingShown(), "Status");
  assert.equal(storedGrouping(), "fact:Department");
});

it("keeps the list as it is under the pointer when the first run gets the remembered fact", async () => {
  await openQueue("fact:Department");
  const drawn = () => [...document.querySelectorAll<HTMLElement>("[data-queue-band], [data-demo-row-id]")].map(node => node.dataset.queueBand ?? node.dataset.demoRowId);
  const before = drawn();
  const facts = { state: "present" as const, value: [{ label: "Department", value: "Library", groupable: true as const }] };
  const queueSurfaces = FIXTURE_DAY_WIRE.queueSurfaces.map(row => ({ ...row, facts, rowRevision: row.rowRevision + 1, actions: [] }));
  const next = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, projectionGeneration: FIXTURE_DAY_WIRE.projectionGeneration + 1, queueSurfaces });
  await movePointer(document, "pointerover");
  await act(async () => push?.(next));
  await vi.waitFor(() => assert.ok(document.querySelector("[data-queue-fact-value]")));
  assert.deepEqual(drawn(), before);
  await movePointer(document, "pointerout");
  assert(headings().includes("value:Library"));
});

it("asks about a cancel with the name the card shows", async () => {
  const cancel = ActionDescriptorWireSchema.parse({ key: "cancel", kind: "command", command: "cancel", expectedVersion: 1, label: "Cancel run", intent: "destructive", icon: "cancel",
    placement: ["footer"], confirm: { title: "Cancel this run?", confirmLabel: "Cancel run", tone: "destructive" } });
  const displayName = { state: "present" as const, value: "Night batch" };
  await openQueue("status", { ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
    String(row.runId) === FIXTURE_IDS.runningRun ? { ...row, displayName, actions: [cancel] } : row) });
  const card = document.querySelector(`[data-demo-row-id="${FIXTURE_IDS.runningRun}"]`);
  assert.equal(card?.querySelector("[data-demo-row-title]")?.textContent, "Night batch");
  await act(async () => card?.querySelector<HTMLButtonElement>('button[aria-label="Cancel run"]')?.click());
  assert.ok(document.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent?.includes("Cancels Night batch."));
});

it("shows only hidden decisions on arrival and day change and opens them without the menu", async () => {
  const [, , done, failed, review, blocked] = FIXTURE_DAY_WIRE.queueSurfaces;
  const day = { ...FIXTURE_DAY_WIRE, queueSurfaces: [done, failed] };
  const previous = DashboardDayWireSchema.parse({ ...day, day: "2026-08-02", queueSurfaces: [done, review, blocked] });
  const hidden = () => [...document.querySelectorAll<HTMLButtonElement>(".queue-header button")].find(button => button.textContent?.includes("need"));
  await openQueue("status", day, ["done"], previous);
  assert.ok(!hidden());
  const arrival = DashboardDayWireSchema.parse({ ...day, projectionGeneration: day.projectionGeneration + 1, queueSurfaces: [done, failed, review] });
  await act(async () => push?.(arrival));
  await vi.waitFor(() => assert.equal(hidden()?.textContent, "1 needs you"));
  await act(async () => {
    const url = new URL(location.href);
    url.searchParams.set("day", previous.day);
    const state = { hrDashboardRouteCursor: 1 };
    window.history.pushState(state, "", url);
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
  await vi.waitFor(() => assert.equal(hidden()?.textContent, "2 need you"));
  await act(async () => hidden()?.click());
  assert.deepEqual(parseRoute(location.search).view?.queueFilter, ["needsYou"]);
  assert.deepEqual(headings(), ["attention"]);
  assert.ok(!hidden());
  for (const row of [review, blocked]) assert.ok(document.querySelector(`[data-demo-row-id="${row.runId}"]`));
});
