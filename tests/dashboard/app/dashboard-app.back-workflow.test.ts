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
import { WorkflowBootstrapPrimitiveSchema } from "../../../src/models/dashboard/bootstrap.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { FIXTURE_IDS } from "../../support/fixtures/dashboard/fixture-queue.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { notificationMounts } from "../../support/helpers/dashboard/notification-mounts.js";

vi.mock("../../../src/dashboard/surfaces/run-start/run-launch.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../../src/dashboard/surfaces/run-start/run-launch.js")>();
  const RunLaunchHost = ({ controller, onApplied }: Parameters<typeof original.RunLaunchHost>[0]) => controller.open
    ? createElement("section", { "aria-label": "Launch" },
      createElement("button", { "aria-label": "Close launch", onClick: () => controller.setOpen(false) }),
      createElement("button", { "aria-label": "Launch Separations", onClick: () => {
        onApplied?.("separations", 1, undefined, "confirmed");
        controller.setOpen(false);
      } }))
    : null;
  return { ...original, RunLaunchHost };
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

const step = (move: () => void) => act(async () => {
  move();
  await new Promise(resolve => setTimeout(resolve, 20));
});

async function bootstrap() {
  const [first] = FIXTURE_BOOTSTRAP.workflows;
  const second = WorkflowBootstrapPrimitiveSchema.parse({ ...first, id: "separations", code: "sp", label: "Separations" });
  return { ...FIXTURE_BOOTSTRAP, workflows: [first, second] };
}

async function mount() {
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, bootstrap, subscribeDay: input => {
    queueMicrotask(() => {
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: "live" });
    });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, "", `/?day=${FIXTURE_DAY_WIRE.day}`);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const dashboard = createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION, previewPreferences: createPersonPreferences("preview") });
  await step(() => root?.render(createElement(DashboardClientProvider, { client, children: dashboard })));
}

const title = () => document.querySelector('[aria-label="Queue header"] h2')?.textContent;

function workflow(name: string) {
  const row = document.querySelector<HTMLButtonElement>(`nav[aria-label="Workflows"] button[aria-label="${name}"]`);
  assert(row, name);
  return row;
}

const shownWorkflow = () => parseRoute(window.location.search).view?.workflow;
const launch = () => document.querySelector('section[aria-label="Launch"]');

function button(name: string) {
  const found = document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
  assert(found, name);
  return found;
}

it("Back returns to the workflow of the first page after another one was chosen", async () => {
  await mount();
  await vi.waitFor(() => assert.equal(title(), "Person Lookup"));
  await step(() => workflow("Separations").click());
  await vi.waitFor(() => assert.equal(title(), "Separations"));
  await step(() => window.history.back());
  await vi.waitFor(() => assert.equal(title(), "Person Lookup"));
  await step(() => window.history.forward());
  await vi.waitFor(() => assert.equal(title(), "Separations"));
});

it("Back returns to the first page after a notification opened a run of another workflow", async () => {
  const { requested, mount: openNotification } = notificationMounts(() => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    return { host, root };
  }, undefined, createPersonPreferences("preview"));
  requested.target = { kind: "run", runId: RunIdSchema.parse(FIXTURE_IDS.failedRun), day: FIXTURE_DAY_WIRE.day };
  await openNotification(false, true);
  assert.equal(title(), "Separations");
  await step(() => window.history.back());
  await vi.waitFor(() => assert.equal(title(), "Person Lookup"));
  assert.equal(shownWorkflow(), "person-lookup");
  await step(() => window.history.forward());
  await vi.waitFor(() => assert.equal(title(), "Separations"));
});

it("Back after closing Start run reopens it for the same workflow", async () => {
  await mount();
  await step(() => button("Start run").click());
  await vi.waitFor(() => assert(launch()));
  await step(() => button("Close launch").click());
  assert.equal(launch() === null, true);
  assert.equal(parseRoute(window.location.search).view?.launchServed, undefined);
  await step(() => window.history.back());
  await vi.waitFor(() => assert(launch()));
  assert.equal(parseRoute(window.location.search).view?.launchServed, "person-lookup");
  assert.equal(shownWorkflow(), "person-lookup");
});

it("Forward returns to the queue of the workflow that was started", async () => {
  await mount();
  await step(() => button("Start run").click());
  await vi.waitFor(() => assert(launch()));
  await step(() => button("Launch Separations").click());
  await vi.waitFor(() => assert.equal(title(), "Separations"));
  assert.equal(launch() === null, true);
  await step(() => window.history.back());
  await vi.waitFor(() => assert.equal(title(), "Person Lookup"));
  await step(() => window.history.forward());
  await vi.waitFor(() => assert.equal(title(), "Separations"));
  assert.equal(shownWorkflow(), "separations");
});
