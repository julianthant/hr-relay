import assert from "node:assert/strict";
import { createElement, useMemo, useState } from "react";
import { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../../src/dashboard/app/dashboard-app-model.js";
import { createDashboardClient, createRowStore } from "../../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { RunReview } from "../../../../src/dashboard/surfaces/run-detail/review/review.js";
import { correctedOcrRecord } from "../../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../../src/models/dashboard/projection.js";
import { ReviewPageSchema, RunDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../../src/models/ocr/review.js";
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

export function editorWorld(unknownOnce = false, delegated = true, hosted?: HostedWorld) {
  let runVersion = 1;
  let page = ocrReviewPageFixture(); assert.ok(page.ocr);
  page = ReviewPageSchema.parse({ ...page, ocr: { ...page.ocr, editing: { state: "available", runVersion },
    ...(delegated ? { approval: { runId: page.runId, gateId: "approve-records", expectedVersion: runVersion } } : {}) } });
  const commands: CommandRequest[] = [], recorded = new Map<string, { request: CommandRequest; result: CommandResult }>();
  let loseReply = unknownOnce;
  let recordedLookup: "recorded" | "missing" | "mismatched-request" | "mismatched-result" = "recorded";
  let onParent = hosted !== undefined;
  const detailFor = (path: string) => hosted !== undefined && path.includes(hosted.parent.row.runId) ? detail(hosted.parent) : detail(selection(runVersion));
  const commit = (body: unknown) => {
    assert.ok(typeof body === "string");
    const request = CommandRequestSchema.parse(JSON.parse(body)); commands.push(request);
    assert.ok(page.ocr);
    if (request.family === "ocr-review") {
      assert.equal(request.target.expectedRevision, page.ocr.revision.revision);
      if (request.type === "add-ocr-record") throw new Error("unexpected add-ocr-record");
      const revision = OcrReviewRevisionSchema.parse({ ...page.ocr.revision, revision: request.target.expectedRevision + 1,
        id: `${page.runId}#${request.target.expectedRevision + 1}`, createdAt: request.requestedAt, origin: { kind: "command", commandId: request.commandId },
        records: page.ocr.revision.records.map(record => {
          if (record.recordId !== request.payload.recordId) return record;
          if (request.type !== "correct-ocr-record") return { ...record, discarded: request.type === "discard-ocr-record" };
          const { pages, ...fields } = request.payload;
          return { ...record, ...fields, ...(record.provenance === undefined ? {} : {
            provenance: { ...record.provenance, pages: pages ?? record.provenance.pages } }) };
        }) });
      runVersion++;
      page = ReviewPageSchema.parse({ ...page, ocr: { ...page.ocr, revision, digest: ocrReviewDigest(revision), editing: { state: "available", runVersion },
        ...(delegated ? { approval: { runId: page.runId, gateId: "approve-records", expectedVersion: runVersion } } : {}) } });
    } else {
      assert.ok(request.family === "gate" && request.payload.ocrApproval);
      const approved = request.payload.ocrApproval;
      const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: request.commandId, sourceRunId: page.runId, revision: approved.expectedRevision,
        reviewDigest: approved.reviewDigest, selectedRecordIds: approved.selectedRecordIds,
        records: approved.selectedRecordIds.map(id => page.ocr?.revision.records.find(record => record.recordId === id)), approvedBy: request.requestedBy, approvedAt: request.requestedAt });
      runVersion++;
      const { approval: _approval, ...review } = page.ocr;
      page = ReviewPageSchema.parse({ ...page, ocr: { ...review, approvedSnapshots: [snapshot], editing: { state: "unavailable", reason: "approved" } } });
    }
    setTimeout(() => { if (!refreshPaused) refresh(); }, 0);
    const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [request.family === "gate" ? { family: "gate", runId: page.runId, gateId: request.target.gateId } : { family: "ocr-review", runId: page.runId }, { family: "run", runId: page.runId }] });
    recorded.set(request.commandId, { request, result });
    if (loseReply) { loseReply = false; throw new TypeError("Synthetic lost response after commit"); }
    return Response.json(result);
  };
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") return commit(init.body);
    if (path.endsWith("/review")) return Response.json({ section: "review", payload: page });
    if (path.includes("/ocr/commands/")) {
      const value = recorded.get(path.split("/").at(-1) ?? "");
      return Response.json(value === undefined || recordedLookup === "missing" ? { state: "unavailable" } : { state: "recorded",
        request: recordedLookup === "mismatched-request" ? { ...value.request, requestedAt: "2030-01-01T00:00:00.000Z" } : value.request,
        result: recordedLookup === "mismatched-result" ? { ...value.result, commandId: "00000000-0000-4000-8000-000000000996" } : value.result });
    }
    return Response.json(detailFor(path));
  } });
  const epoch = { client, bootstrap: FIXTURE_BOOTSTRAP }, day = FIXTURE_DAY_WIRE.day;
  const dayRequest = { client, day, epoch };
  const scope = { actorId: "local-operator", client, authority: epoch, dayRequest };
  let refresh: () => void = () => undefined;
  let refreshPaused = false;
  let dayRefreshes = 0;
  const binding: DashboardCommandBinding = { scope, executor: new CommandExecutor(() => scope), feedback: () => undefined,
    authority: { epoch, catalog: [], now: () => FIXTURE_BOOTSTRAP.serverClock.now, today: day, day,
      dayState: { rows: createRowStore(), request: dayRequest, day: { state: "loaded", value: FIXTURE_DAY_WIRE }, connection: { state: "connecting" },
        refresh: () => { dayRefreshes++; if (!refreshPaused) refresh(); }, subscribePublications: () => () => undefined }, selection: { route: { start: false }, workflowId: "ocr" } } };
  function Harness() {
    const [revision, setRevision] = useState(runVersion);
    refresh = () => setRevision(runVersion);
    const view = useMemo(() => hosted === undefined ? binding : hostedBinding(binding, hosted, revision), [revision]);
    const selected = hosted !== undefined && onParent ? hosted.parent : selection(revision);
    return createElement(DashboardClientProvider, { client, children: createElement(DashboardCommandBindingProvider, { binding: view,
      children: createElement(RunReview, { selection: selected }) }) });
  }
  return { client, binding, commands, Harness, dayRefreshes: () => dayRefreshes, page: () => page, pauseRefresh: () => { refreshPaused = true; },
    recordedLookup: (mode: typeof recordedLookup) => { recordedLookup = mode; }, showParent: (value: boolean) => { onParent = value; },
    resumeRefresh: () => { refreshPaused = false; refresh(); }, externalChange: (values: Readonly<Record<string, string>> = {}) => {
    assert.ok(page.ocr);
    const previous = page, review = page.ocr, nextRevision = review.revision.revision + 1;
    const revision = OcrReviewRevisionSchema.parse({ ...review.revision, revision: nextRevision, id: `${page.runId}#${nextRevision}`,
      origin: { kind: "command", commandId: crypto.randomUUID() }, records: review.revision.records.map((record, index) => index === 0
        ? { ...record, ...correctedOcrRecord(previous, record.recordId, values) } : record) });
    runVersion++;
    page = ReviewPageSchema.parse({ ...page, ocr: { ...review, revision, digest: ocrReviewDigest(revision), editing: { state: "available", runVersion },
      ...(delegated ? { approval: { runId: page.runId, gateId: "approve-records", expectedVersion: runVersion } } : {}) } });
    refresh();
  } };
}
