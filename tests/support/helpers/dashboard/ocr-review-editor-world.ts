import assert from "node:assert/strict";
import { act, createElement, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import { vi } from "vitest";
import { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient, createRowStore, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { createQueueRowRevisions } from "../../../../src/dashboard/state/use-dashboard-day.js";
import { RunReview } from "../../../../src/dashboard/surfaces/run-detail/review/review.js";
import { correctedOcrRecord } from "../../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { ReviewPageSchema, RunDetailWireSchema, type ReviewPage } from "../../../../src/models/dashboard/run-detail.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../../src/models/ocr/review.js";
import { LocalDateSchema } from "../../../../src/rules/identity/ids.js";
import { CommandRequestSchema, CommandResultSchema, type CommandRequest, type CommandResult } from "../../../../src/rules/commands/commands.js";
import { FIXTURE_BOOTSTRAP } from "../../fixtures/dashboard/fixture-bootstrap.js";
import { FIXTURE_DAY_WIRE } from "../../fixtures/dashboard/fixture-queue.js";
import { ocrReviewPageFixture } from "../../fixtures/dashboard/ocr-review.js";
import { SOURCE_RUN_ID } from "../../fixtures/ocr/source-pages.js";

export function selection(revision = 1) {
  const base = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "single"); assert.ok(base);
  return { row: QueueSurfaceWireSchema.parse({ ...base, runId: SOURCE_RUN_ID, workflowId: "ocr", parent: null,
    status: "running", title: "Synthetic source", rowRevision: revision, actions: [], panelKind: "review", availableSections: ["logs", "review"],
    endedAt: { state: "absent", reason: "Running" }, gateOpenedAt: { state: "absent", reason: "No gate" } }), workflowLabel: "OCR" };
}
export function detail(selected = selection()) {
  const row = selected.row;
  return RunDetailWireSchema.parse({ runId: row.runId, rowRevision: row.rowRevision, panelKind: "review",
    header: { runId: row.runId, workflowId: row.workflowId, traceId: row.traceId, title: row.title, status: row.status, attempt: row.attempt },
    timeline: { steps: [], events: [] }, gate: { state: "absent", reason: "No gate" }, outcome: { state: "absent", reason: "Running" },
    context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, availableSections: ["logs", "review"] });
}

export function parentRow(revision = 1) {
  const base = selection(revision);
  return { ...base, row: QueueSurfaceWireSchema.parse({ ...base.row, runId: "00000000-0000-4000-8000-000000000996", workflowId: "oath-upload" }) };
}

export function hostedReviewRow(parent: ReturnType<typeof parentRow>): QueueSurfaceWire {
  const base = selection();
  return QueueSurfaceWireSchema.parse({ ...base.row, runId: SOURCE_RUN_ID, workflowId: "ocr",
    parent: { runId: parent.row.runId, visibility: "hidden-unless-failed", partitionDay: "2026-11-18", workflowId: "oath-upload", label: "Oath upload", panelKind: "run", status: "running", title: "Oath upload" } });
}

type HostedWorld = { parent: ReturnType<typeof parentRow>; lag: number };

function hostedBinding(binding: DashboardCommandBinding, hosted: HostedWorld, revision: number): DashboardCommandBinding {
  const surface = QueueSurfaceWireSchema.parse({ ...hostedReviewRow(hosted.parent), rowRevision: revision + hosted.lag });
  const day = { ...FIXTURE_DAY_WIRE, queueSurfaces: [...FIXTURE_DAY_WIRE.queueSurfaces, surface] };
  return { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, day: { state: "loaded", value: day } } } };
}

type RecordedLookup = "recorded" | "missing" | "mismatched-request" | "mismatched-result";
type OcrReview = NonNullable<ReviewPage["ocr"]>;
type WorldState = { runVersion: number; deliveredVersion: number; page: ReviewPage; delegated: boolean; hosted?: HostedWorld; onParent: boolean;
  commands: CommandRequest[]; recorded: Map<string, { request: CommandRequest; result: CommandResult }>; loseReply: boolean;
  lookup: RecordedLookup; show: () => void; churn: () => void; refreshPaused: boolean; dayRefreshes: number; replyHeld?: Promise<void>;
  queueRows: ReturnType<typeof createQueueRowRevisions> };

function deliverDay(state: WorldState) {
  state.deliveredVersion = state.runVersion;
  const surface = state.hosted === undefined ? selection(state.deliveredVersion).row
    : QueueSurfaceWireSchema.parse({ ...hostedReviewRow(state.hosted.parent), rowRevision: state.deliveredVersion + state.hosted.lag });
  state.queueRows.deliver({ ...FIXTURE_DAY_WIRE, queueSurfaces: [...FIXTURE_DAY_WIRE.queueSurfaces, surface] });
  state.show();
}

function editablePage(state: WorldState, ocr: Omit<OcrReview, "digest"> & { digest: string }): ReviewPage {
  return ReviewPageSchema.parse({ ...state.page, ocr: { ...ocr, editing: { state: "available", runVersion: state.runVersion },
    ...(state.delegated ? { approval: { runId: state.page.runId, gateId: "approve-records", expectedVersion: state.runVersion } } : {}) } });
}

function applyReviewCommand(state: WorldState, ocr: OcrReview, request: Extract<CommandRequest, { family: "ocr-review" }>) {
  assert.equal(request.target.expectedRevision, ocr.revision.revision);
  if (request.type === "add-ocr-record") throw new Error("unexpected add-ocr-record");
  const revision = OcrReviewRevisionSchema.parse({ ...ocr.revision, revision: request.target.expectedRevision + 1,
    id: `${state.page.runId}#${request.target.expectedRevision + 1}`, createdAt: request.requestedAt, origin: { kind: "command", commandId: request.commandId },
    records: ocr.revision.records.map(record => {
      if (record.recordId !== request.payload.recordId) return record;
      if (request.type !== "correct-ocr-record") return { ...record, discarded: request.type === "discard-ocr-record" };
      const { pages, ...fields } = request.payload;
      return { ...record, ...fields, ...(record.provenance === undefined ? {} : {
        provenance: { ...record.provenance, pages: pages ?? record.provenance.pages } }) };
    }) });
  state.runVersion++;
  state.page = editablePage(state, { ...ocr, revision, digest: ocrReviewDigest(revision) });
}

function applyApproval(state: WorldState, ocr: OcrReview, request: CommandRequest) {
  assert.ok(request.family === "gate" && request.payload.ocrApproval);
  const approved = request.payload.ocrApproval;
  const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: request.commandId, sourceRunId: state.page.runId, revision: approved.expectedRevision,
    reviewDigest: approved.reviewDigest, selectedRecordIds: approved.selectedRecordIds,
    records: approved.selectedRecordIds.map(id => ocr.revision.records.find(record => record.recordId === id)), approvedBy: request.requestedBy, approvedAt: request.requestedAt });
  state.runVersion++;
  const { approval: _approval, ...review } = ocr;
  state.page = ReviewPageSchema.parse({ ...state.page, ocr: { ...review, approvedSnapshots: [snapshot], editing: { state: "unavailable", reason: "approved" } } });
}

function commitCommand(state: WorldState, body: unknown) {
  assert.ok(typeof body === "string");
  const request = CommandRequestSchema.parse(JSON.parse(body)); state.commands.push(request);
  const ocr = state.page.ocr; assert.ok(ocr);
  if (request.family === "ocr-review") applyReviewCommand(state, ocr, request);
  else applyApproval(state, ocr, request);
  setTimeout(() => { if (!state.refreshPaused) deliverDay(state); }, 0);
  const runId = state.page.runId;
  const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [request.family === "gate" ? { family: "gate", runId, gateId: request.target.gateId } : { family: "ocr-review", runId }, { family: "run", runId }] });
  state.recorded.set(request.commandId, { request, result });
  if (!state.loseReply) return Response.json(result);
  state.loseReply = false;
  return undefined;
}

async function serveWorld(state: WorldState, url: string, init: RequestInit | undefined) {
  const path = new URL(url).pathname;
  if (init?.method === "POST") {
    const reply = commitCommand(state, init.body);
    await state.replyHeld;
    if (reply === undefined) throw new TypeError("Synthetic lost response after commit");
    return reply;
  }
  if (path.endsWith("/review")) return Response.json({ section: "review", payload: state.page });
  if (path.includes("/ocr/commands/")) {
    const value = state.recorded.get(path.split("/").at(-1) ?? ""), lookup = state.lookup;
    return Response.json(value === undefined || lookup === "missing" ? { state: "unavailable" } : { state: "recorded",
      request: lookup === "mismatched-request" ? { ...value.request, requestedAt: "2030-01-01T00:00:00.000Z" } : value.request,
      result: lookup === "mismatched-result" ? { ...value.result, commandId: "00000000-0000-4000-8000-000000000996" } : value.result });
  }
  const hosted = state.hosted;
  return Response.json(hosted !== undefined && path.includes(hosted.parent.row.runId) ? detail(hosted.parent) : detail(selection(state.deliveredVersion)));
}

function worldBinding(state: WorldState, client: DashboardClient): DashboardCommandBinding {
  const epoch = { client, bootstrap: FIXTURE_BOOTSTRAP }, day = FIXTURE_DAY_WIRE.day;
  const dayRequest = { client, day, epoch };
  const scope = { actorId: "local-operator", client, authority: epoch, dayRequest };
  return { scope, executor: new CommandExecutor(() => scope), feedback: () => undefined,
    authority: { epoch, catalog: [], now: () => FIXTURE_BOOTSTRAP.serverClock.now, today: day, day,
      dayState: { rows: createRowStore(), request: dayRequest, day: { state: "loaded", value: FIXTURE_DAY_WIRE }, connection: { state: "connecting" },
        refresh: () => { state.dayRefreshes++; if (!state.refreshPaused) deliverDay(state); }, subscribePublications: () => () => undefined, ...state.queueRows.read },
      selection: { route: { start: false }, workflowId: "ocr" } } };
}

function worldHarness(state: WorldState, client: DashboardClient, binding: DashboardCommandBinding) {
  return function Harness() {
    const [revision, setRevision] = useState(state.deliveredVersion), [churned, setChurned] = useState(0);
    state.show = () => setRevision(state.deliveredVersion);
    state.churn = () => setChurned(value => value + 1);
    const view = useMemo(() => ({ ...state.hosted === undefined ? binding : hostedBinding(binding, state.hosted, revision) }), [revision, churned]);
    const selected = state.hosted !== undefined && state.onParent ? state.hosted.parent : selection(revision);
    return createElement(DashboardClientProvider, { client, children: createElement(DashboardCommandBindingProvider, { binding: view,
      children: createElement(RunReview, { selection: selected }) }) });
  };
}

function holdReplies(state: WorldState) {
  const held = Promise.withResolvers<void>();
  state.replyHeld = held.promise;
  return () => { state.replyHeld = undefined; held.resolve(); };
}

function externalChange(state: WorldState, values: Readonly<Record<string, string>>) {
  const previous = state.page, review = previous.ocr; assert.ok(review);
  const nextRevision = review.revision.revision + 1;
  const revision = OcrReviewRevisionSchema.parse({ ...review.revision, revision: nextRevision, id: `${previous.runId}#${nextRevision}`,
    origin: { kind: "command", commandId: crypto.randomUUID() }, records: review.revision.records.map((record, index) => index === 0
      ? { ...record, ...correctedOcrRecord(previous, record.recordId, values) } : record) });
  state.runVersion++;
  state.page = editablePage(state, { ...review, revision, digest: ocrReviewDigest(revision) });
  deliverDay(state);
}

export function editorWorld(unknownOnce = false, delegated = true, hosted?: HostedWorld) {
  const state: WorldState = { runVersion: 1, deliveredVersion: 1, page: ocrReviewPageFixture(), delegated, hosted, onParent: hosted !== undefined, commands: [],
    recorded: new Map<string, { request: CommandRequest; result: CommandResult }>(),
    loseReply: unknownOnce, lookup: "recorded", show: () => undefined, churn: () => undefined, refreshPaused: false, dayRefreshes: 0, queueRows: createQueueRowRevisions() };
  const initial = state.page.ocr; assert.ok(initial);
  state.page = editablePage(state, initial);
  deliverDay(state);
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => serveWorld(state, String(url), init) });
  const binding = worldBinding(state, client);
  return { client, binding, commands: state.commands, Harness: worldHarness(state, client, binding), dayRefreshes: () => state.dayRefreshes,
    page: () => state.page, pauseRefresh: () => { state.refreshPaused = true; }, recordedLookup: (mode: RecordedLookup) => { state.lookup = mode; },
    showParent: (value: boolean) => { state.onParent = value; }, holdReplies: () => holdReplies(state), resumeRefresh: () => { state.refreshPaused = false; deliverDay(state); }, churnBinding: () => state.churn(),
    resetStream: () => state.queueRows.invalidate(), switchDay: () => { state.queueRows.invalidate(); state.queueRows.deliver({ ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse("2026-11-19") }); },
    externalChange: (values: Readonly<Record<string, string>> = {}) => externalChange(state, values) };
}

export function stubEditorGlobals() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
}

export async function mountEditorHost(h: ReturnType<typeof editorWorld>, attach: (host: HTMLElement) => Root) {
  if (!vi.isFakeTimers()) vi.useFakeTimers();
  const host = document.createElement("div"); document.body.append(host);
  const root = attach(host);
  await act(async () => root.render(createElement(h.Harness)));
  await vi.waitFor(() => assert.ok(host.querySelector<HTMLInputElement>('input[name="contact.name"]')));
  return host;
}

export function changeInput(host: HTMLElement, key: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`input[name="${key}"]`); assert.ok(input);
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value"); assert.ok(descriptor !== undefined && typeof descriptor.set === "function");
  descriptor.set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

export async function saveEdits() { await act(async () => { await vi.advanceTimersByTimeAsync(450); await vi.advanceTimersByTimeAsync(10); }); }

export function button(host: HTMLElement, label: string) {
  const target = [...host.querySelectorAll("button")].find(candidate => candidate.textContent === label); assert.ok(target); return target;
}
