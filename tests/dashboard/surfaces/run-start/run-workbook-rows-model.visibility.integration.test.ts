// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import type { RunStartWorkflow } from "../../../../src/dashboard/surfaces/run-start/run-start.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";
import { createRunStartDialogHarness } from "../../../support/helpers/dashboard/run-start-dialog-harness.js";

const world = createRunJourneyWorld();
const h = createRunStartDialogHarness();
afterEach(async () => {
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

function traffic(origin: string, ids: string[]) {
  const reads: { id: string; signal: AbortSignal; served: Promise<Response>; reply: PromiseWithResolvers<Response> }[] = [];
  const writes: string[] = [];
  const client = createDashboardClient({ baseUrl: origin, surface: () => "run-start", fetchImpl: async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    const { pathname, search } = new URL(url);
    const method = init?.method ?? "GET";
    if (method !== "GET") writes.push(method + " " + pathname);
    const id = ids.find(key => pathname + search === "/api/v1/workbooks/" + encodeURIComponent(key));
    if (!id || method !== "GET") return fetch(url, { ...init, headers });
    assert.ok(init?.signal);
    const reply = Promise.withResolvers<Response>();
    reads.push({ id, signal: init.signal, served: fetch(url, { ...init, headers, signal: null }), reply });
    return reply.promise;
  } });
  return { client, reads, writes };
}

async function launch() {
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
  const { client, reads, writes } = traffic(relay.origin, [a, b]);
  await client.readProfileSession();
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const dialog = await h.openDialog(client, { workflows: [workflow], panelWorkflowId: workflow.workflowId });
  await relay.waitFor(() => h.buttons().find(button => button.textContent?.trim() === "Add spreadsheet" && !button.disabled), "ready spreadsheet picker");
  async function unchanged() {
    assert.deepEqual(writes, []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.deepEqual(relay.stored.startOutcomes(), []);
    assert.deepEqual(relay.stored.parkedWrites(), []);
    assert.deepEqual(await relay.client.workbookOpen(a), first);
    assert.deepEqual(await relay.client.workbookOpen(b), second);
  }
  return { a, b, reads, dialog, show, unchanged };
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
