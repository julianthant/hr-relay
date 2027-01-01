// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import type { WorkspaceRail } from "../../../src/dashboard/surfaces/shell/workspace-rail.js";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { run, uuid, NOW } from "../../support/helpers/dashboard/queue-sections-fixtures.js";
import { servedFixtureSources } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

type RailProps = Parameters<typeof WorkspaceRail.type>[0];

const handed = vi.hoisted((): RailProps[] => []);
const renders = vi.hoisted(() => vi.fn());
vi.mock("../../../src/dashboard/surfaces/shell/workflow-rail.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/surfaces/shell/workflow-rail.js")>();
  return { WorkflowRail: (props: Parameters<typeof actual.WorkflowRail>[0]) => {
    renders();
    return createElement(actual.WorkflowRail, props);
  } };
});
vi.mock("../../../src/dashboard/surfaces/shell/workspace-rail.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/dashboard/surfaces/shell/workspace-rail.js")>();
  return { WorkspaceRail: (props: RailProps) => {
    handed.push(props);
    return createElement(actual.WorkspaceRail, props);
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

async function openWorkspace(): Promise<(day: DashboardDayWire) => Promise<void>> {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  let deliver: ((day: DashboardDayWire) => void) | undefined;
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    if (input.day === FIXTURE_DAY_WIRE.day) deliver = day => { input.onDay(day); };
    queueMicrotask(() => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const children = createElement(DashboardApp, { workflowComposition: workflows => ({ sources: servedFixtureSources(workflows) }) });
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children })));
  await vi.waitFor(() => assert.ok(handed.at(-1)?.rail.counts?.size));
  await act(async () => vi.dynamicImportSettled());
  return async day => {
    assert(deliver);
    const send = deliver;
    await act(async () => send(day));
  };
}

const changed = (before: object, after: object): readonly string[] =>
  Object.entries(after).filter(([name, value]) => !Object.is(value, Reflect.get(before, name))).map(([name]) => name);

it("skips a rail render for equal counts and renders once for changed counts", async () => {
  const deliver = await openWorkspace();
  const [row, ...others] = FIXTURE_DAY_WIRE.queueSurfaces;
  const before = handed.at(-1), draws = handed.length;
  assert(before);
  const drawn = renders.mock.calls.length;
  assert.ok(drawn > 0);
  const description = () => document.querySelector('nav[aria-label="Workflows"] button[aria-label="Person Lookup"]')?.getAttribute("aria-description");
  const workflowCounts = structuredClone(FIXTURE_DAY_WIRE.workflowCounts);
  await deliver({ ...FIXTURE_DAY_WIRE, workflowCounts, queueSurfaces: [{ ...row, title: "Updated title" }, ...others] });
  const after = handed.at(-1);
  assert(after);
  assert.ok(handed.length > draws);
  assert.deepEqual(changed({ ...before, rail: undefined }, { ...after, rail: undefined }), []);
  assert.deepEqual(changed(before.rail, after.rail).filter(name => name !== "counts"), []);
  assert.deepEqual(after.rail.counts, before.rail.counts);
  assert.equal(after.rail, before.rail);
  assert.equal(renders.mock.calls.length, drawn);
  await deliver({ ...FIXTURE_DAY_WIRE, workflowCounts, queueSurfaces: [{ ...row, title: "Updated title", status: "running" }, ...others] });
  const updated = handed.at(-1);
  assert(updated);
  assert.deepEqual(changed({ ...after, rail: undefined }, { ...updated, rail: undefined }), []);
  assert.deepEqual(changed(after.rail, updated.rail), ["counts"]);
  assert.notDeepEqual(updated.rail.counts, after.rail.counts);
  assert.equal(renders.mock.calls.length, drawn + 1);
  const first = after.rail.counts?.get(row.workflowId);
  assert.ok(first);
  assert.equal(updated.rail.counts?.get(row.workflowId), first + 1);
  assert.equal(description(), `${first + 1} running`);
  const session = { state: "present", itemScope: "workflow", sessionId: uuid(700), presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: NOW } };
  const queueSurfaces = ["Ann", "Ben"].map((name, index) => run(index + 1, name, "running", { workflowId: row.workflowId, session }));
  await deliver({ ...FIXTURE_DAY_WIRE, workflowCounts, queueSurfaces });
  assert.equal(renders.mock.calls.length, drawn + 2);
  assert.equal(description(), "1 running");
  assert.deepEqual(handed.at(-1)?.rail.counts, new Map([[row.workflowId, 1]]));
});
