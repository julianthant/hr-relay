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
import { servedFixtureSources } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

type RailProps = Parameters<typeof WorkspaceRail.type>[0];

const handed = vi.hoisted((): RailProps[] => []);
vi.mock("../../../src/dashboard/surfaces/shell/workspace-rail.js", () => ({ WorkspaceRail: (props: RailProps) => {
  handed.push(props);
  return null;
} }));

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
  await vi.waitFor(() => assert.ok(handed.at(-1)?.rail.counts?.length));
  await act(async () => vi.dynamicImportSettled());
  return async day => {
    assert(deliver);
    const send = deliver;
    await act(async () => send(day));
  };
}

const changed = (before: object, after: object): readonly string[] =>
  Object.entries(after).filter(([name, value]) => !Object.is(value, Reflect.get(before, name))).map(([name]) => name);

it("hands the rail nothing new besides the served counts when one Queue row changes state", async () => {
  const deliver = await openWorkspace();
  const [row, ...others] = FIXTURE_DAY_WIRE.queueSurfaces;
  const before = handed.at(-1), draws = handed.length;
  assert(before);
  await deliver({ ...FIXTURE_DAY_WIRE, queueSurfaces: [{ ...row, status: row.status === "failed" ? "running" : "failed" }, ...others] });
  const after = handed.at(-1);
  assert(after);
  assert.ok(handed.length > draws);
  assert.deepEqual(changed({ ...before, rail: undefined }, { ...after, rail: undefined }), []);
  assert.deepEqual(changed(before.rail, after.rail).filter(name => name !== "counts"), []);
  assert.deepEqual(after.rail.counts, before.rail.counts);
});
