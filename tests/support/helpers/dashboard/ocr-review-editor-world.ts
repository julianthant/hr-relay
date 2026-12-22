import assert from "node:assert/strict";
import { act, createElement, useLayoutEffect, useMemo, useState } from "react";
import type { Root } from "react-dom/client";
import { vi } from "vitest";
import { CommandExecutor, type CommandExecutionScope } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { protocolError } from "../../../../src/dashboard/client/errors.js";
import type { SubscriptionState } from "../../../../src/dashboard/client/subscriptions/subscription.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { useDashboardDay, type DashboardDayState } from "../../../../src/dashboard/state/use-dashboard-day.js";
import { RunReview } from "../../../../src/dashboard/surfaces/run-detail/review/review.js";
import { correctedOcrRecord } from "../../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { ReviewPageSchema, RunDetailWireSchema, type ReviewPage } from "../../../../src/models/dashboard/run-detail.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../../src/models/ocr/review.js";
import { LocalDateSchema, type LocalDate } from "../../../../src/rules/identity/ids.js";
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

type HostedWorld = { parent: ReturnType<typeof parentRow>; lag: number; surface?: QueueSurfaceWire };
type DayStream = { input: Parameters<DashboardClient["subscribeDay"]>[0]; closed: boolean };
const ACTOR = "local-operator";

type RecordedLookup = "recorded" | "missing" | "mismatched-request" | "mismatched-result";
type OcrReview = NonNullable<ReviewPage["ocr"]>;
type WorldState = { runVersion: number; deliveredVersion: number; page: ReviewPage; delegated: boolean; hosted?: HostedWorld; onParent: boolean;
  commands: CommandRequest[]; recorded: Map<string, { request: CommandRequest; result: CommandResult }>; loseReply: boolean;
  lookup: RecordedLookup; rejectNextSave?: boolean; show: () => void; churn: () => void; refreshPaused: boolean; dayRefreshes: number; replyHeld?: Promise<void>;
  day: LocalDate; open: boolean; streams: DayStream[]; scope?: CommandExecutionScope };

function dayFrame(state: WorldState, day: string) {
  const hosted = state.hosted, surface = hosted === undefined ? selection(state.deliveredVersion).row
    : QueueSurfaceWireSchema.parse({ ...hosted.surface ?? hostedReviewRow(hosted.parent), rowRevision: state.deliveredVersion + hosted.lag });
  return { ...FIXTURE_DAY_WIRE, day: LocalDateSchema.parse(day), queueSurfaces: [...FIXTURE_DAY_WIRE.queueSurfaces, surface] };
}

function deliverDay(state: WorldState) {
  state.deliveredVersion = state.runVersion;
  serveFrames(state);
}

function serveFrames(state: WorldState) {
  for (const stream of state.streams) if (!stream.closed) stream.input.onDay(dayFrame(state, stream.input.day));
  state.show();
}

function streamState(state: WorldState, connection: SubscriptionState) {
  for (const stream of state.streams) if (!stream.closed) stream.input.onState(connection);
}

function serveDay(state: WorldState, input: DayStream["input"]) {
  const stream: DayStream = { input, closed: false };
  state.streams.push(stream);
  if (!state.refreshPaused) input.onDay(dayFrame(state, input.day));
  return { select: () => undefined, close: () => { stream.closed = true; } };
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
      const { contactAddress: _previousAddress, ...prior } = record;
      return { ...prior, ...fields, ...(record.provenance === undefined ? {} : {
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
  if (state.rejectNextSave && request.family === "ocr-review") {
    state.rejectNextSave = false;
    return Response.json(CommandResultSchema.parse({ state: "rejected", commandId: request.commandId,
      code: "OCR_REVIEW_REFUSED", message: "Synthetic save refused" }));
  }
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

type HostParts = { client: DashboardClient; epoch: { client: DashboardClient; bootstrap: typeof FIXTURE_BOOTSTRAP }; executor: CommandExecutor; scope: CommandExecutionScope; dayState: DashboardDayState };

function worldBinding(state: WorldState, { epoch, executor, scope, dayState }: HostParts): DashboardCommandBinding {
  return { scope, executor, feedback: () => undefined,
    authority: { epoch, catalog: [], now: () => FIXTURE_BOOTSTRAP.serverClock.now, today: FIXTURE_DAY_WIRE.day, day: state.day,
      dayState: { ...dayState, refresh: () => { state.dayRefreshes++; dayState.refresh(); } },
      selection: { route: { start: false }, workflowId: "ocr" } } };
}

function dayHost(state: WorldState, { client, executor, epoch }: Pick<HostParts, "client" | "executor" | "epoch">) {
  return function DayHost() {
    const [, setTick] = useState(0), [churned, setChurned] = useState(0);
    state.show = () => setTick(value => value + 1);
    state.churn = () => setChurned(value => value + 1);
    const dayState = useDashboardDay(state.day, epoch, ACTOR);
    const scope = useMemo(() => Object.freeze({ actorId: ACTOR, client, authority: epoch, dayRequest: dayState.request }), [dayState.request]);
    state.scope = scope;
    useLayoutEffect(() => { state.scope = scope; return () => { if (state.scope === scope) state.scope = undefined; }; }, [scope]);
    const binding = useMemo(() => worldBinding(state, { client, epoch, executor, scope, dayState }), [scope, dayState, churned]);
    const delivered = state.deliveredVersion, onParent = state.hosted !== undefined && state.onParent;
    const selected = useMemo(() => state.hosted !== undefined && onParent ? state.hosted.parent : selection(delivered), [delivered, onParent]);
    return createElement(DashboardCommandBindingProvider, { binding, children: state.open ? createElement(RunReview, { selection: selected }) : null });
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

function reshow(state: WorldState, change: (state: WorldState) => void) {
  change(state);
  state.show();
}

function worldClient(state: WorldState): DashboardClient {
  return { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => serveWorld(state, String(url), init) }),
    subscribeDay: input => serveDay(state, input) };
}

export function editorWorld(unknownOnce = false, delegated = true, hosted?: HostedWorld, verifiedAddress = false) {
  const state: WorldState = { runVersion: 1, deliveredVersion: 1, page: ocrReviewPageFixture(), delegated, hosted, onParent: hosted !== undefined, commands: [],
    recorded: new Map<string, { request: CommandRequest; result: CommandResult }>(), loseReply: unknownOnce, lookup: "recorded",
    show: () => undefined, churn: () => undefined, refreshPaused: false, dayRefreshes: 0, day: FIXTURE_DAY_WIRE.day, open: true, streams: [] };
  const initial = state.page.ocr; assert.ok(initial);
  if (verifiedAddress) initial.revision.records = initial.revision.records.map(record => ({ ...record, contactAddress: { kind: "explicit",
    fields: { address1: "1 Example Street", address2: "Unit 2", city: null, state: null, postalCode: null, country: "Canada" } } }));
  state.page = editablePage(state, initial);
  const client = worldClient(state), executor = new CommandExecutor(() => state.scope), epoch = { client, bootstrap: FIXTURE_BOOTSTRAP };
  const DayHost = dayHost(state, { client, executor, epoch });
  return { client, executor, epoch, actor: ACTOR, commands: state.commands, dayRefreshes: () => state.dayRefreshes, page: () => state.page,
    Harness: () => createElement(DashboardClientProvider, { client, children: createElement(DayHost) }),
    pauseRefresh: () => { state.refreshPaused = true; }, recordedLookup: (mode: RecordedLookup) => { state.lookup = mode; },
    rejectNextSave: () => { state.rejectNextSave = true; },
    holdReplies: () => holdReplies(state), resumeRefresh: () => { state.refreshPaused = false; deliverDay(state); }, serveStaleDay: () => serveFrames(state), churnBinding: () => state.churn(),
    showParent: (value: boolean) => reshow(state, world => { world.onParent = value; }),
    openRecords: (open: boolean) => reshow(state, world => { world.open = open; }),
    switchDay: (day: LocalDate) => reshow(state, world => { world.day = day; }),
    resetStream: () => streamState(state, { state: "connecting" }),
    failStream: () => streamState(state, { state: "stopped", error: protocolError("synthetic-day-stream-failure") }),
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
