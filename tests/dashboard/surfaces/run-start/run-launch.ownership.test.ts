// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, it, vi } from "vitest";
import { ViewNavigationProvider } from "../../../../src/dashboard/app/navigation/view-navigation.js";
import { useDashboardRouting } from "../../../../src/dashboard/app/dashboard-session-model.js";
import { useWorkspaceLaunch } from "../../../../src/dashboard/app/workspace-navigation-model.js";
import type { DashboardClient } from "../../../../src/dashboard/client/index.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { useDashboardCommandBinding } from "../../../../src/dashboard/state/client-context-model.js";
import { RunLaunchHost } from "../../../../src/dashboard/surfaces/run-start/run-launch.js";
import * as requests from "../../../../src/dashboard/surfaces/run-start/run-start-request-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { projectWorkbookCompatibility } from "../../../../src/models/dashboard/workbook-library.js";
import { snapshot, workStudy } from "../../../support/fixtures/dashboard/run-launch-draft-fixtures.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { h, settleAll } from "./run-start.dialog-plan.js";

const workflow = { ...workStudy, requiredWorkbookFields: ["eid"], workbookCheck: { id: "check", keyFieldId: "eid" },
  workbookReference: { id: "roster", keyFieldId: "eid", mode: "keys" as const, writableFields: [] } };
const catalog = buildWorkflowCatalog([workflow], servedFixtureSources([workflow]));
const source = { runId: snapshot.source.runId, expectedVersion: snapshot.source.version, label: "Earlier run" };
const restored = RerunValuesSnapshotSchema.parse({ ...snapshot, source: { ...snapshot.source, workflow: workflow.workflowId, outcome: "done" },
  steps: snapshot.steps.filter(step => step.state === "completed"),
  sourceInput: { state: "partial", value: { emplId: "10000001", effectiveDate: "2026-08-03" }, identityCopied: true },
  spreadsheets: [{ typeId: "roster", libraryId: "people", sheetId: "a" }, { typeId: "check", libraryId: "extra", sheetId: "b" }] });
const originalUrl = window.location.href;
const originalState: unknown = window.history.state;
type Routing = ReturnType<typeof useDashboardRouting>;
let controller: ReturnType<typeof useWorkspaceLaunch>["controller"];
let routing: Routing;
const root = () => createRoot(document.body.appendChild(document.createElement("div")));
let mounted: ReturnType<typeof root>;

function Host(props: Routing) {
  const binding = useDashboardCommandBinding();
  assert.ok(binding);
  controller = useWorkspaceLaunch(props, binding.authority.epoch, workflow.workflowId, vi.fn()).controller;
  return createElement(RunLaunchHost, { controller, catalog, actorId: binding.scope.actorId, panelWorkflowId: workflow.workflowId });
}

function Workspace() {
  routing = useDashboardRouting({ profile: undefined });
  return createElement(ViewNavigationProvider, { route: routing.route, setRoute: routing.setRoute, children: createElement(Host, routing) });
}

function launchFixture() {
  mounted = root();
  const preview = vi.spyOn(requests, "useRunStartInputPreview");
  const read = vi.fn<DashboardClient["rerunValues"]>().mockResolvedValue({ state: "available", snapshot: restored });
  const unexpected = vi.fn(async () => { throw new Error("unexpected command"); });
  const checks = vi.fn(async () => h.READY);
  const books = vi.fn(async () => []);
  const client = h.stubClient({ rerunValues: read, readPreflight: checks, rerunPreflight: unexpected, submitStartPlan: unexpected,
    executeCommand: unexpected, previewRerunWarnings: unexpected, workbookCatalog: books, workbookList: books,
    workbookCompatibility: async () => projectWorkbookCompatibility([{ ...workflow, id: workflow.workflowId }], []), workbookTypes: books, workbookOpen: unexpected });
  async function render(actorId = h.ACTOR_ID, rollover = false) {
    await act(async () => mounted.render(createElement(ToastProvider, null, createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId, ...(rollover ? { nowIso: "2026-08-05T17:05:00.000Z" } : {}),
        children: createElement(Workspace) }) }))));
    await settleAll();
  }
  async function launch(text?: string, oneClick = false) {
    await act(async () => controller.openRerun({ ...source }, text, oneClick));
    await settleAll();
  }
  return { preview, read, unexpected, checks, books, render, launch };
}

afterEach(async () => {
  await act(async () => mounted.unmount());
  window.history.replaceState(originalState, "", originalUrl);
  vi.restoreAllMocks();
  await h.cleanup();
});

it.each([false, true])("retires a routed one-click launch and accepts the identical row again with ABA %s", async aba => {
  const view = launchFixture();
  const pending = Promise.withResolvers<Awaited<ReturnType<DashboardClient["rerunValues"]>>>();
  view.read.mockReturnValueOnce(pending.promise);
  await view.render();
  await view.launch(undefined, true);
  assert.equal(controller.rerunInOneClick, true);
  assert.equal(routing.route.view?.launchStage, "Start");
  assert.ok(view.checks.mock.calls.length > 0 && view.books.mock.calls.length > 0);
  view.checks.mockClear();
  view.books.mockClear();
  await view.render("other-operator", true);
  if (aba) await view.render();
  await act(async () => pending.resolve({ state: "available", snapshot: restored }));
  await settleAll();
  assert.equal(controller.open, false);
  assert.equal(controller.rerunInOneClick, false);
  assert.equal(routing.route.view?.launchRerun, undefined);
  assert.equal(view.checks.mock.calls.length, 0);
  assert.equal(view.books.mock.calls.length, 0);
  assert.equal(view.read.mock.calls.length, 1);
  assert.ok(!document.querySelector(".launch-dialog"));
  assert.equal(view.preview.mock.calls.some(([input]) => input.snapshot !== null), false);
  await view.launch(undefined, true);
  assert.equal(view.read.mock.calls.length, 2);
  assert.deepEqual(view.preview.mock.calls.at(-1)?.[0].snapshot, restored);
  assert.ok(document.querySelector(".launch-dialog"));
  assert.equal(view.unexpected.mock.calls.length, 0);
});

it("keeps a failed source latched when the workspace epoch drops its correction", async () => {
  const view = launchFixture();
  view.read.mockRejectedValueOnce(new Error("source unavailable"));
  await view.render();
  await view.launch("10000002");
  assert.equal(controller.rerunInputText, "10000002");
  assert.match(document.body.textContent ?? "", /Could not load the earlier run/u);
  await view.render(h.ACTOR_ID, true);
  assert.equal(controller.rerunInputText, undefined);
  assert.equal(view.read.mock.calls.length, 1);
  assert.ok(h.buttons().some(button => h.buttonName(button) === "Retry"));
  assert.equal(view.preview.mock.calls.some(([input]) => input.snapshot !== null), false);
  assert.equal(view.unexpected.mock.calls.length, 0);
});

it("clears restored identity, date facts and workbook picks before the first expired preview", async () => {
  const view = launchFixture();
  await view.render();
  await view.launch();
  await act(async () => routing.setRoute(current => ({ ...current, view: { ...current.view, launchStage: "Start" } })));
  assert.match(document.body.textContent ?? "", /08\/03\/2026/u);
  const before = view.preview.mock.calls.at(-1)?.[0].draft;
  assert.equal(before?.text, "10000001");
  assert.deepEqual(before?.referenceSelections, { roster: { libraryId: "people", sheetIds: ["a"] } });
  assert.deepEqual(before?.checkPicks, { extra: { sheetIds: ["b"] } });
  view.preview.mockClear();
  await view.render(h.ACTOR_ID, true);
  assert.match(document.body.textContent ?? "", /The dashboard changed before the result could be confirmed/u);
  assert.doesNotMatch(document.body.textContent ?? "", /08\/03\/2026|10000001/u);
  assert.ok(view.preview.mock.calls.length > 0);
  for (const [{ draft, typedValues, snapshot: current }] of view.preview.mock.calls) {
    assert.equal(current, null);
    assert.equal(draft.text, "");
    assert.equal(typedValues.effectiveDate, "");
    assert.deepEqual(draft.referenceSelections, {});
    assert.deepEqual(draft.referenceDrafts, {});
    assert.deepEqual(draft.checkPicks, {});
  }
  assert.ok(view.preview.mock.results.every(result => result.type === "return" && result.value.submissions.length === 0));
  assert.equal(view.read.mock.calls.length, 1);
  assert.equal(view.unexpected.mock.calls.length, 0);
});
