// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DashboardErrorReportSchema } from "../../../../src/models/events/debug-report.js";
import { StartPlanRequestSchema, type StartPlanRequest } from "../../../../src/models/dashboard/start-plan.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { ToastProvider } from "../../../../src/dashboard/ds/ui.js";
import { SettingsPage } from "../../../../src/dashboard/surfaces/settings/settings.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { RUN_DIALOG_READY } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import { servedFixtureSources } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { dialogControls } from "../../../support/helpers/dashboard/run-start-dialog-controls.js";
import { afterEach, it, vi } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { RunStartDialog, type RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const world = createRunJourneyWorld();
const h = createRunStartDialogHarness();
let mounted: Root | undefined;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined;
  vi.useRealTimers();
  await h.cleanup();
  vi.restoreAllMocks();
  await world.cleanup();
});

function roster(name: string, fields: readonly string[]) {
  return { name, themes: [], hasFormulas: false, sheets: [{
    id: "sheet", name: "People", width: fields.length, hidden: [],
    columnBindings: fields.map((fieldId, sourceColumn) => ({
      id: String(sourceColumn), sourceColumn, sourceHeader: fieldId, fieldId, basis: "manual",
    })),
    rows: [
      { id: "header", cells: fields.map(value => ({ value })) },
      { id: "person", cells: fields.map(field => ({ value: field === "email" ? name + "@example.test" : "" })) },
    ],
  }] };
}

function requestJson(body: RequestInit["body"]): unknown {
  assert.ok(typeof body === "string");
  return JSON.parse(body);
}

function traffic(origin: string, ids: string[], settings: boolean) {
  const plans: StartPlanRequest[] = [];
  const plan = Promise.withResolvers<Response>();
  const reads: { id: string; signal: AbortSignal; served: Promise<Response>; reply: PromiseWithResolvers<Response> }[] = [];
  const writes: string[] = [];
  const reports: { route: string; reason: string | undefined }[] = [];
  const client = createDashboardClient({ baseUrl: origin, surface: () => "run-start", fetchImpl: async (url, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    const { pathname, search } = new URL(url);
    const method = init.method ?? "GET";
    if (method !== "GET") writes.push(method + " " + pathname);
    if (method === "POST" && pathname + search === "/api/v1/debug/errors") {
      const { route, reason, reportId } = DashboardErrorReportSchema.parse(requestJson(init.body));
      reports.push({ route, reason });
      return Response.json({ state: "recorded", reportId }, { status: 201 });
    }
    if (settings && method === "GET" && pathname === "/api/v1/preflight") return Response.json(RUN_DIALOG_READY);
    if (settings && method !== "GET") {
      assert.equal(method + " " + pathname, "POST /api/v1/start-plans");
      plans.push(StartPlanRequestSchema.parse(requestJson(init.body)));
      return plan.promise;
    }
    const id = ids.find(key => pathname + search === "/api/v1/workbooks/" + encodeURIComponent(key));
    if (!id || method !== "GET") return fetch(url, { ...init, headers });
    assert.ok(init.signal);
    const reply = Promise.withResolvers<Response>();
    reads.push({ id, signal: init.signal, served: fetch(url, { ...init, headers, signal: null }), reply });
    return reply.promise;
  } });
  return { client, reads, writes, reports, plans, plan };
}

async function withSettings(client: ReturnType<typeof createDashboardClient>, workflow: RunStartWorkflow) {
  const catalog = buildWorkflowCatalog([workflow], servedFixtureSources([workflow]));
  function Workspace() {
    const [hidden, setHidden] = useState(false);
    return createElement("main", null,
      createElement("button", { onClick: () => setHidden(true) }, "Settings"),
      createElement(RunStartDialog, { open: true, hidden, catalog, panelWorkflowId: workflow.workflowId,
        actorId: h.ACTOR_ID, onOpenChange: next => h.closed.push(next) }),
      hidden && createElement(SettingsPage, {
        navigation: { section: "keyboard", backToRun: true, onClose: () => setHidden(false), onSection: () => undefined },
        profile: { actorId: h.ACTOR_ID, profileName: "Synthetic Operator", descriptorFingerprint: h.HASH },
      }));
  }
  h.closed.length = 0;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  mounted = root;
  await act(async () => root.render(createElement(ToastProvider, null, createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: h.ACTOR_ID, children: createElement(Workspace) }) }))));
  return dialogControls(async () => { throw new Error("Use Settings to cover the dialog"); });
}

async function launch(settings = false) {
  const descriptor = DESCRIPTORS.find(flow => flow.id === "onboarding");
  assert.ok(descriptor?.surfaces.inputRun);
  const workflow: RunStartWorkflow = {
    ...h.WORKFLOWS[0], workflowId: descriptor.id, label: descriptor.label, version: descriptor.version,
    requiredWorkbookFields: [...descriptor.requiredWorkbookFields], workbookReference: descriptor.workbookReference,
    steps: projectStartSteps(descriptor), inputRun: { state: "present", surface: descriptor.surfaces.inputRun },
  };
  const relay = await world.open();
  await relay.client.readProfileSession();
  const first = await relay.client.workbookCreate(roster("first", workflow.requiredWorkbookFields));
  const second = await relay.client.workbookCreate(roster("second", workflow.requiredWorkbookFields));
  const a = first.libraryId;
  const b = second.libraryId;
  const { client, reads, writes, reports, plans, plan } = traffic(relay.origin, [a, b], settings);
  await client.readProfileSession();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const dialog = settings ? await withSettings(client, workflow) : await h.openDialog(client, { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await relay.waitFor(() => h.buttons().find(button => button.textContent?.trim() === "Add spreadsheet" && !button.disabled), "ready spreadsheet picker");
  async function unchanged(expected: string[] = []) {
    assert.deepEqual(writes, expected);
    assert.deepEqual(relay.stored.runs(), []);
    assert.deepEqual(relay.stored.startOutcomes(), []);
    assert.deepEqual(relay.stored.parkedWrites(), []);
    assert.deepEqual(relay.stored.writes(), []);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.deepEqual(await relay.client.workbookOpen(a), first);
    assert.deepEqual(await relay.client.workbookOpen(b), second);
  }
  return { a, b, reads, reports, dialog, show, unchanged, plans, plan };
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const busy = () => Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "busy", retryable: true }, { status: 503 });

it("wakes only the latest hidden Run Start source and keeps completed rows across window visibility changes", async () => {
  const { b, reads, dialog, show, unchanged } = await launch();
  show("hidden");
  await h.chooseReference("first");
  await h.chooseReference("second");
  assert.equal(reads.length, 0);
  assert.equal(dialog.disabled("Next"), true);
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Input");
  await act(async () => show("visible"));
  assert.deepEqual(reads.map(read => read.id), [b]);
  await act(async () => reads[0].reply.resolve(await reads[0].served));
  assert.match(dialog.text(), /second@example\.test/u);
  assert.equal(dialog.disabled("Next"), false);
  await act(async () => show("hidden"));
  await act(async () => show("visible"));
  assert.equal(reads.length, 1);
  assert.match(dialog.text(), /second@example\.test/u);
  await unchanged();
});

it("aborts superseded and covered Run Start reads, rejects stale rows and reopens the selected source fresh", async () => {
  const { a, b, reads, dialog, unchanged } = await launch();
  await h.chooseReference("first");
  await h.chooseReference("second");
  assert.deepEqual(reads.map(read => read.id), [a, b]);
  assert.equal(reads[0].signal.aborted, true);
  await act(async () => reads[1].reply.resolve(await reads[1].served));
  await act(async () => reads[0].reply.resolve(await reads[0].served));
  assert.match(dialog.text(), /second@example\.test/u);
  assert.doesNotMatch(dialog.text(), /first@example\.test/u);
  await h.chooseReference("first");
  assert.doesNotMatch(dialog.text(), /second@example\.test/u);
  assert.equal(dialog.disabled("Next"), true);
  await dialog.rerender({ hidden: true });
  assert.equal(reads[2].signal.aborted, true);
  await act(async () => reads[2].reply.resolve(await reads[2].served));
  await dialog.rerender({ hidden: false });
  assert.deepEqual(reads.map(read => read.id), [a, b, a, a]);
  assert.equal(dialog.disabled("Next"), true);
  await act(async () => reads[3].reply.resolve(await reads[3].served));
  assert.match(dialog.text(), /first@example\.test/u);
  assert.equal(dialog.disabled("Next"), false);
  await unchanged();
});

it.each(["close", "unmount"])("parks a busy Run Start retry and retires backoff on %s without diagnostics", async end => {
  const { a, reads, dialog, show, unchanged } = await launch();
  await h.chooseReference("first");
  await reads[0].served;
  vi.useFakeTimers();
  reads[0].reply.resolve(busy());
  await advance(249);
  assert.equal(reads.length, 1);
  show("hidden");
  await advance(1);
  assert.equal(reads.length, 1);
  await act(async () => show("visible"));
  assert.deepEqual(reads.map(read => read.id), [a, a]);
  await reads[1].served;
  reads[1].reply.resolve(busy());
  await advance(249);
  if (end === "close") await dialog.rerender({ open: false });
  else await h.cleanup();
  await advance(1);
  await act(async () => show("hidden"));
  await act(async () => show("visible"));
  await advance(10_000);
  assert.equal(reads.length, 2);
  vi.useRealTimers();
  await unchanged();
});

type Dialog = Awaited<ReturnType<typeof launch>>["dialog"];

async function openSettings(dialog: Dialog) {
  await dialog.press("Settings");
  assert.ok(!document.querySelector(".launch-dialog"));
  assert.match(dialog.text(), /Keyboard/u);
  assert.equal(dialog.disabled("Back to app, Close settings"), false);
}

async function resumeRead() {
  const session = await launch(true);
  const { dialog, reads, a } = session;
  await h.chooseReference("first");
  await openSettings(dialog);
  assert.equal(reads[0].signal.aborted, true);
  await dialog.press("Back to app, Close settings");
  assert.deepEqual(reads.map(read => read.id), [a, a]);
  await act(async () => reads[0].reply.resolve(await reads[0].served));
  assert.equal(dialog.disabled("Next"), true);
  return session;
}

async function resumedRows() {
  const session = await resumeRead();
  const { reads, dialog } = session;
  await act(async () => reads[1].reply.resolve(await reads[1].served));
  assert.equal(dialog.disabled("Next"), false);
  return session;
}

it("keeps ready rows, Next and unsaved choices through Settings on Input and customized Steps", async () => {
  const { a, reads, dialog, unchanged } = await resumedRows();
  const mode = document.querySelector<HTMLInputElement>('input[type="radio"][value="rehire"]');
  assert.ok(mode);
  await act(async () => mode.click());
  await openSettings(dialog);
  await dialog.press("Back to app, Close settings");
  assert.equal(dialog.disabled("Next"), false);
  assert.ok(document.querySelector('input[value="rehire"]:checked'));
  await dialog.press("Next");
  await dialog.choosePriority("bulk");
  await dialog.press("Customize steps");
  await dialog.press("Next");
  assert.equal(dialog.stage(), "Steps");
  await openSettings(dialog);
  await dialog.press("Back to app, Close settings");
  assert.equal(dialog.stage(), "Steps");
  assert.equal(dialog.disabled("Start live run"), false);
  await dialog.press("2 Start");
  const priority = [...document.querySelectorAll<HTMLInputElement>('input[role="switch"], input[role="checkbox"]')]
    .find(input => input.closest("label")?.querySelector(".ds-switch-copy > span")?.textContent === "Priority");
  assert.equal(priority?.checked, false);
  assert.equal(dialog.disabled("Next"), false);
  await dialog.press("1 Input");
  assert.ok(document.querySelector('input[value="rehire"]:checked'));
  assert.match(dialog.text(), /first@example\.test/u);
  assert.deepEqual(reads.map(read => read.id), [a, a]);
  await unchanged();
});

it("keeps the held Start plan and its visible row refusal across consecutive Settings visits", async () => {
  const { a, reads, dialog, plans, plan, unchanged } = await resumedRows();
  await dialog.press("Next");
  await dialog.choosePriority("bulk");
  await dialog.press("Start live run");
  assert.equal(plans.length, 1);
  assert.equal(plans[0].priority, "bulk");
  assert.deepEqual(plans[0].submissions, [{ email: "first@example.test", mode: "new-hire" }]);
  assert.equal(plans[0].workbookReferences?.[0].libraryId, a);
  await openSettings(dialog);
  await act(async () => plan.resolve(Response.json({
    ...h.planResponse("5a000000-0000-4000-8000-000000000001"), workflowId: "onboarding", priority: "bulk",
    planned: [], refused: [{ entry: 1, code: "active-run-exists", message: "Duplicate email refused" }],
  })));
  const refusal = /People · Row 2: first@example\.test already has a run in progress/u;
  await dialog.press("Back to app, Close settings");
  assert.equal(dialog.stage(), "Start");
  assert.match(dialog.text(), refusal);
  await openSettings(dialog);
  await dialog.press("Back to app, Close settings");
  assert.match(dialog.text(), refusal);
  assert.equal(dialog.disabled("Start live run"), true);
  assert.deepEqual(reads.map(read => read.id), [a, a]);
  assert.equal(plans.length, 1);
  assert.deepEqual(h.closed, []);
  await unchanged(["POST /api/v1/start-plans"]);
});

it("preserves a settled row failure through Settings and replaces it only for the new source", async () => {
  const { a, b, reads, reports, dialog, unchanged } = await resumeRead();
  assert.deepEqual(reports, []);
  await reads[1].served;
  await act(async () => reads[1].reply.resolve(Response.json({})));
  const expectedReports = [{ route: "client:workbookOpen", reason: "response-schema-invalid" }];
  assert.deepEqual(reports, expectedReports);
  const failed = /Could not read first\. The data sent was not in the expected form/u;
  assert.match(dialog.text(), failed);
  await openSettings(dialog);
  await dialog.press("Back to app, Close settings");
  assert.match(dialog.text(), failed);
  assert.equal(dialog.disabled("Retry"), false);
  assert.equal(dialog.disabled("Next"), true);
  await h.chooseReference("second");
  assert.doesNotMatch(dialog.text(), failed);
  await openSettings(dialog);
  assert.equal(reads[2].signal.aborted, true);
  await act(async () => reads[2].reply.resolve(await reads[2].served));
  await dialog.press("Back to app, Close settings");
  assert.equal(dialog.disabled("Next"), true);
  assert.doesNotMatch(dialog.text(), /second@example\.test/u);
  await act(async () => reads[3].reply.resolve(await reads[3].served));
  assert.match(dialog.text(), /second@example\.test/u);
  assert.equal(dialog.disabled("Next"), false);
  assert.deepEqual(reads.map(read => read.id), [a, a, b, b]);
  assert.deepEqual(reports, expectedReports);
  await unchanged(["POST /api/v1/debug/errors"]);
});
