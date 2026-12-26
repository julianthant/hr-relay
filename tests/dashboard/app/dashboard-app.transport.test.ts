// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, describe, it } from "vitest";
import { WORKFLOW_SOURCES } from "../../../src/dashboard/app/workflow-sources.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { createDashboardAppTransport, settle } from "../../support/helpers/dashboard/dashboard-app-transport.js";
import { createFixtureBff } from "../../support/helpers/dashboard/fixture-bff.js";
import { FIXTURE_DAY_WIRE } from "../../support/helpers/dashboard/mock-world/fixture-queue.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../support/helpers/dashboard/mock-world/workflow-composition.js";

const { dispose, mount } = createDashboardAppTransport();
afterEach(dispose);

function servedSessionMocks(workflows: Parameters<typeof MOCK_WORKFLOW_COMPOSITION>[0]) {
  const composition = MOCK_WORKFLOW_COMPOSITION(workflows);
  const registered = new Set(workflows.map(flow => flow.workflowId));
  for (const id of Object.keys(WORKFLOW_SOURCES)) assert.equal(composition.sources[id], registered.has(id) ? "served" : "hidden", id);
  return Object.freeze({ ...composition, sessionsHarness: undefined });
}

it("renders an authenticated child workflow without a public launch source", async () => {
  const parent = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "operation" && row.memberRunIds.length === 3);
  assert.ok(parent?.surfaceKind === "operation");
  const member = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === parent.memberRunIds[1]);
  assert.ok(member);

  const rows = [parent, { ...member, workflowId: "ocr-page", status: member.status === "queued" ? "blocked" as const : "queued" as const }];
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, snapshotCursor: "pc:201",
    queueSurfaces: rows, attemptHistory: undefined });
  const h = await mount();
  await h.deliver(day);
  await act(async () => h.host.querySelector<HTMLButtonElement>("[data-queue-chevron]")?.click());
  assert.ok(h.host.textContent?.includes(parent.title));
  assert.ok(h.host.textContent?.includes(member.title));
  const memberLine = h.host.querySelector(`[data-demo-row-id="${member.runId}"]`);
  assert.ok(memberLine instanceof HTMLElement);
  await act(async () => memberLine.click());
  await settle();
  assert.ok(h.host.querySelector(`[data-demo-row-id="${parent.runId}"]`));
  assert.ok(h.host.querySelector(`[data-demo-row-id="${member.runId}"]`));
});
function withTitle(title: string, cursor: string, revision: number): DashboardDayWire {
  return DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, snapshotCursor: cursor,
    queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row => row.surfaceKind === 'single' ? { ...row, title, rowRevision: revision, actions: row.actions.map(action => action.kind === "command" ? { ...action, expectedVersion: revision } : action) } : row) });
}

describe("real mounted dashboard through the typed mock transport", () => {
  it("retains the served Delete run label when its original row disappears", async () => {
    const candidate = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "single" && row.actions.some(action => action.kind === "command" && action.command === "delete"));
    assert.ok(candidate);
    const action = candidate.actions.find(entry => entry.kind === "command" && entry.command === "delete");
    assert.ok(action);
    assert.equal(action.label, "Delete run");
    const commands: unknown[] = [];
    const h = await mount({ command: body => { commands.push(body); return Promise.reject(new Error("lost-response")); } });
    const row = h.host.querySelector(`[data-demo-row-id="${candidate.runId}"]`);
    assert.ok(row);
    const button = [...row.querySelectorAll("button")].find(entry => entry.getAttribute("aria-label")?.startsWith(action.label));
    assert.ok(button);
    await act(async () => button.click());
    const confirm = [...document.querySelectorAll('[role="dialog"] button')].find(entry => entry.textContent?.trim() === action.label);
    assert.ok(confirm instanceof HTMLButtonElement);
    await act(async () => confirm.click()); await settle();
    assert.equal(commands.length, 1);
    await h.deliver(DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE, snapshotCursor: "pc:200", queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.filter(entry => entry.runId !== candidate.runId) }));
    assert.equal(h.host.querySelector(`[data-demo-row-id="${candidate.runId}"]`) === null, true);
    assert.ok([...document.querySelectorAll("[data-notice]")].some(row => row.textContent === "Delete not confirmed for 1 run"));
    assert.ok(![...document.querySelectorAll('[data-slot="toast"]')].some(toast => toast.textContent?.includes("Delete not confirmed")));
    assert.equal(commands.length, 1, "a lost response must not dispatch a second command");
  });
  it('serves registered workflows, mocks the other previews, and serves Sessions', async () => {
    const h = await mount({ workflowComposition: servedSessionMocks });
    assert.equal(h.streams.length, 1);
    assert.equal(h.requests.some(request => request.url.includes(`/events/v1?topics=dashboard-day:${FIXTURE_DAY_WIRE.day}`)), true);
    assert.match(h.host.textContent ?? '', /Person Lookup/u);
    assert(h.host.querySelector('[data-mock-ready="true"]'));
  });
  it('keeps an unknown launch workflow in the explicit unavailable destination', async () => {
    const view = encodeURIComponent(JSON.stringify({ launchWorkflow: 'unregistered-workflow' }));
    const h = await mount({ workflowComposition: servedSessionMocks, search: `start=1&view=${view}` });
    assert.match(h.host.textContent ?? '', /Destination unavailable/u);
    assert.match(h.host.textContent ?? '', /This launch workflow is not registered/u);
    assert.equal(h.streams.length, 1);
    const recover = [...h.host.querySelectorAll('button')].find(button => button.textContent === 'Open dashboard'); assert(recover);
    await act(async () => recover.click());
    assert.equal(h.host.querySelectorAll('[aria-label="Session Panel"]').length, 1);
    assert.equal(h.host.querySelectorAll('button[data-assistant-launcher]').length, 1);
  });
  it("opens an available workflow from a launch link whose workflow is gone", async () => {
    const view = encodeURIComponent(JSON.stringify({ launchServed: "removed-workflow", workflow: "removed-workflow" }));
    const h = await mount({ workflowComposition: servedSessionMocks, search: `start=1&view=${view}` });
    const recover = [...h.host.querySelectorAll("button")].find(button => button.textContent === "Open dashboard");
    assert(recover);
    await act(async () => recover.click());
    await settle();
    assert.doesNotMatch(h.host.textContent ?? "", /This workflow is not available/u);
    assert.equal(h.host.querySelector('[aria-label="Queue header"] h2')?.textContent, "Person Lookup");
    assert.equal(new URLSearchParams(window.location.search).has("view"), false);
  });
  it('keeps slow bootstrap in loading geometry until a parsed response arrives', async () => {
    let resolve!: (response: Response) => void;
    const boot = new Promise<Response>(done => { resolve = done; });
    const h = await mount({ boot });
    assert(h.host.querySelector('[aria-busy="true"]'));
    assert.doesNotMatch(h.host.textContent ?? '', /No workflows|No .* runs|Could not load/u);
    const { app } = createFixtureBff();
    await act(async () => resolve(await app.request('/api/v1/bootstrap'))); await settle();
    assert(h.host.querySelector('[aria-label="Queue"]'));
  });
  it('shows an unavailable bootstrap without fixture success or a misleading empty queue', async () => {
    const h = await mount({ bootFailure: true });
    assert(h.host.querySelector('[data-mock-ready="failed"]'));
    assert.equal(h.host.querySelector('[aria-label="Queue"]') === null, true);
    assert.equal(h.streams.length, 0);
  });
  it('keeps an initially slow stream distinct from a loaded empty day', async () => {
    const h = await mount({ delayDay: true });
    assert(h.host.querySelector('[aria-busy="true"]'));
    assert.doesNotMatch(h.host.textContent ?? '', /No Person Lookup runs/u);
    await h.deliver(FIXTURE_DAY_WIRE);
    assert(h.host.querySelector('[aria-label="Queue"]'));
  });
  it('ignores an older cursor after the current exact queue snapshot', async () => {
    const h = await mount();
    await h.deliver(withTitle('Current synthetic record', 'pc:200', 200));
    assert.match(h.host.textContent ?? '', /Current synthetic record/u);
    await h.stale(withTitle('Stale synthetic record', 'pc:199', 199));
    assert.doesNotMatch(h.host.textContent ?? '', /Stale synthetic record/u);
    assert.match(h.host.textContent ?? '', /Current synthetic record/u);
  });
  it('retains the last queue during reconnect and resumes with its exact cursor', async () => {
    const h = await mount();
    await h.deliver(withTitle('Before disconnect', 'pc:200', 200)); await h.disconnect();
    assert.match(h.host.textContent ?? '', /Before disconnect/u);
    for (let count = 0; count < 100 && h.streams.length < 2; count++) await settle();
    assert.equal(h.streams.length, 2);
    assert.equal(h.requests.filter(request => request.url.includes('/events/v1?')).at(-1)?.resume, 'pc:200');
    await h.deliver(withTitle('After reconnect', 'pc:201', 201));
    assert.match(h.host.textContent ?? '', /After reconnect/u);
    assert.doesNotMatch(h.host.textContent ?? '', /Before disconnect/u);
  });
});
