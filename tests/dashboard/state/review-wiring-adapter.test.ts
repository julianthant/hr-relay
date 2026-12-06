import { CommandExecutor } from "../../../src/dashboard/app/commands/command-executor.js";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import { CommandRequestSchema, CommandResultSchema, type CommandRequest, type CommandResult } from "../../../src/rules/commands/commands.js";
import { OcrReviewRevisionSchema, OcrApprovedSnapshotSchema, ocrReviewDigest } from "../../../src/models/ocr/review.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, it, vi } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { readRunReview } from "../../../src/dashboard/state/review-wiring-adapter.js";
import { ROW_REVISION_WAIT_MS } from "../../../src/dashboard/state/run-wiring-adapter.js";
import { RunReview } from "../../../src/dashboard/surfaces/run-detail/review/review.js";
import { correctedOcrRecord } from "../../../src/dashboard/surfaces/run-detail/review/review-model.js";
import { QueueSurfaceWireSchema, type QueueSurfaceWire } from "../../../src/models/dashboard/projection.js";
import { ReviewPageSchema, RunDetailWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { ocrReviewPageFixture } from "../../support/fixtures/dashboard/ocr-review.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import { createRowStore } from "../../../src/dashboard/client/index.js";

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function selection(revision = 1) {
  const base = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.surfaceKind === "single"); assert.ok(base);
  return { row: QueueSurfaceWireSchema.parse({ ...base, runId: SOURCE_RUN_ID, workflowId: "ocr", parent: null,
    status: "running", title: "Synthetic source", rowRevision: revision, actions: [], panelKind: "review", availableSections: ["logs", "review"],
    endedAt: { state: "absent", reason: "Running" }, gateOpenedAt: { state: "absent", reason: "No gate" } }), workflowLabel: "OCR" };
}
function detail(selected = selection()) {
  const row = selected.row;
  return RunDetailWireSchema.parse({ runId: row.runId, rowRevision: row.rowRevision, panelKind: "review",
    header: { runId: row.runId, workflowId: row.workflowId, traceId: row.traceId, title: row.title, status: row.status, attempt: row.attempt },
    timeline: { steps: [], events: [] }, gate: { state: "absent", reason: "No gate" }, outcome: { state: "absent", reason: "Running" },
    context: { dataFacts: 0, evidenceFacts: 0, attempts: 1 }, availableSections: ["logs", "review"] });
}

it("opens the exact stable record, retains operator focus on refresh, and retries a changed source image", async () => {
  let revision = 1;
  const fetchImage = vi.fn(async (source: string) => ({ url: `blob:${source}`, release: vi.fn() }));
  const client = { ...createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(SOURCE_RUN_ID, revision) } : detail(selection(revision))) }),
    fetchAuthenticatedResource: fetchImage };
  const record = ocrReviewPageFixture().ocr?.revision.records[1]; assert.ok(record);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  const render = () => createElement(DashboardClientProvider, { client,
    children: createElement(RunReview, { selection: selection(revision), focus: { runId: SOURCE_RUN_ID, recordId: record.recordId } }) });
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.equal(document.activeElement?.closest<HTMLElement>("[data-review-record-id]")?.dataset.reviewRecordId, record.recordId));
  const cards = [...host.querySelectorAll<HTMLElement>("[data-review-record-id]")];
  assert.equal(cards.length, 2);
  const firstHeading = cards[0].querySelector<HTMLElement>("[data-ocr-review-heading]"); assert.ok(firstHeading);
  firstHeading.focus();
  const image = await vi.waitFor(() => { const loaded = cards[1].querySelector("img"); assert.match(loaded?.getAttribute("src") ?? "", /^blob:.*revision=1$/u); assert.ok(loaded); return loaded; });
  await act(async () => image.dispatchEvent(new Event("error")));
  assert.match(cards[1].textContent ?? "", /Source page unavailable/u);
  revision = 2;
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.match(cards[1].querySelector("img")?.getAttribute("src") ?? "", /^blob:.*revision=2$/u));
  assert.ok(fetchImage.mock.calls.some(([source]) => { const target = new URL(source);
    return target.pathname.startsWith(`/api/v1/runs/${SOURCE_RUN_ID}/ocr/pages/`) && target.searchParams.get("revision") === "2"; }));
  assert.equal(document.activeElement === firstHeading, true);
  assert.equal(host.querySelectorAll('input:not([disabled])').length, 0);
  assert.doesNotMatch(host.textContent ?? "", /Approved/u);
});

it("refuses foreign record focus and a mismatched detail revision without selecting another person", async () => {
  const selected = selection();
  let detailRevision = selected.row.rowRevision + 1;
  let sectionReads = 0;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => {
    if (String(input).endsWith("/review")) { sectionReads++; return Response.json({ section: "review", payload: ocrReviewPageFixture() }); }
    return Response.json({ ...detail(selected), rowRevision: detailRevision });
  } });
  await assert.rejects(readRunReview(client, selected, new AbortController().signal), /RUN_REVIEW_IDENTITY_MISMATCH/u);
  assert.equal(sectionReads, 0);
  detailRevision = selected.row.rowRevision;
  const record = ocrReviewPageFixture().ocr?.revision.records[1]; assert.ok(record);
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(RunReview, { selection: selected, focus: { runId: RunIdSchema.parse("00000000-0000-4000-8000-000000000999"), recordId: record.recordId } }) })));
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Record unavailable/u));
  assert.equal(host.querySelectorAll("[data-review-record-id]").length, 0);
});

it("focuses a newly selected run even when the same document record ID appears in both runs", async () => {
  let selected = selection();
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
    String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(selected.row.runId) } : detail(selected)) });
  const host = document.createElement("div"), outside = document.createElement("button"); document.body.append(host, outside); root = createRoot(host);
  const render = () => createElement(DashboardClientProvider, { client, children: createElement(RunReview, { selection: selected }) });
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.ok(document.activeElement?.hasAttribute("data-ocr-review-heading")));
  outside.focus();
  selected = { ...selected, row: QueueSurfaceWireSchema.parse({ ...selected.row, runId: "00000000-0000-4000-8000-000000000997" }) };
  await act(async () => root?.render(render()));
  await vi.waitFor(() => assert.ok(document.activeElement?.hasAttribute("data-ocr-review-heading")));
});

function parentRow(revision = 1) {
  const base = selection(revision);
  return { ...base, row: QueueSurfaceWireSchema.parse({ ...base.row, runId: "00000000-0000-4000-8000-000000000996", workflowId: "oath-upload" }) };
}
const parentClient = (parent: ReturnType<typeof parentRow>) => createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async input => Response.json(
  String(input).endsWith("/review") ? { section: "review", payload: ocrReviewPageFixture(SOURCE_RUN_ID) } : detail(parent)) });

it("opens the hosted OCR review a parent run serves under the OCR run's own identity", async () => {
  const parent = parentRow();
  const page = await readRunReview(parentClient(parent), parent, new AbortController().signal, [SOURCE_RUN_ID]);
  assert.equal(page.runId, SOURCE_RUN_ID);
});

it("refuses a review payload for a run the row neither is nor hosts", async () => {
  const parent = parentRow();
  await assert.rejects(readRunReview(parentClient(parent), parent, new AbortController().signal, ["00000000-0000-4000-8000-000000000995"]), /IDENTITY_MISMATCH/u);
  await assert.rejects(readRunReview(parentClient(parent), parent, new AbortController().signal), /IDENTITY_MISMATCH/u);
});

function hostedReviewRow(parent: ReturnType<typeof parentRow>): QueueSurfaceWire {
  const base = selection();
  return QueueSurfaceWireSchema.parse({ ...base.row, runId: SOURCE_RUN_ID, workflowId: "ocr",
    parent: { runId: parent.row.runId, visibility: "hidden-unless-failed", partitionDay: "2026-11-18", workflowId: "oath-upload", label: "Oath upload", panelKind: "run", status: "running", title: "Oath upload" } });
}

async function mountParentRecords(parent: ReturnType<typeof parentRow>, hosted: QueueSurfaceWire) {
  const world = editorWorld();
  const day = { ...FIXTURE_DAY_WIRE, queueSurfaces: [...FIXTURE_DAY_WIRE.queueSurfaces, hosted] };
  const binding: DashboardCommandBinding = { ...world.binding, authority: { ...world.binding.authority, dayState: { ...world.binding.authority.dayState, day: { state: "loaded", value: day } } } };
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client: parentClient(parent), children: createElement(DashboardCommandBindingProvider, { binding,
    children: createElement(RunReview, { selection: parent }) }) })));
  return host;
}

it("mounts the parent's Records view on the hosted OCR review named by the loaded day", async () => {
  const parent = parentRow();
  const host = await mountParentRecords(parent, hostedReviewRow(parent));
  await vi.waitFor(() => assert.equal(host.querySelectorAll("[data-review-record-id]").length, 2));
});

it.each(["inline", "without a served review section"] as const)("refuses the hosted review when the OCR child is %s", async reason => {
  const parent = parentRow();
  const hosted = hostedReviewRow(parent);
  assert.ok(hosted.parent);
  const candidate = QueueSurfaceWireSchema.parse({ ...hosted, ...(reason === "inline"
    ? { parent: { ...hosted.parent, visibility: "inline" } }
    : { availableSections: ["logs"] }) });
  const host = await mountParentRecords(parent, candidate);
  await vi.waitFor(() => assert.match(host.textContent ?? "", /Review unavailable/u));
  assert.equal(host.querySelectorAll("[data-review-record-id]").length, 0);
});

function editorWorld(unknownOnce = false, delegated = true, hosted?: { parent: ReturnType<typeof parentRow>; lag: number }) {
  let runVersion = 1;
  let page = ocrReviewPageFixture(); assert.ok(page.ocr);
  page = ReviewPageSchema.parse({ ...page, ocr: { ...page.ocr, editing: { state: "available", runVersion },
    ...(delegated ? { approval: { runId: page.runId, gateId: "approve-records", expectedVersion: runVersion } } : {}) } });
  const commands: CommandRequest[] = [], recorded = new Map<string, { request: CommandRequest; result: CommandResult }>();
  let loseReply = unknownOnce;
  let recordedLookup: "recorded" | "missing" | "mismatched-request" | "mismatched-result" = "recorded";
  const detailFor = (path: string) => hosted !== undefined && path.includes(hosted.parent.row.runId) ? detail(hosted.parent) : detail(selection(runVersion));
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    const path = new URL(url).pathname;
    if (init?.method === "POST") {
      const body = init.body; assert.ok(typeof body === "string");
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
    }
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
    const view = useMemo<DashboardCommandBinding>(() => hosted === undefined ? binding : { ...binding, authority: { ...binding.authority, dayState: { ...binding.authority.dayState, day: { state: "loaded", value: { ...FIXTURE_DAY_WIRE,
      queueSurfaces: [...FIXTURE_DAY_WIRE.queueSurfaces, QueueSurfaceWireSchema.parse({ ...hostedReviewRow(hosted.parent), rowRevision: revision + hosted.lag })] } } } } }, [revision]);
    return createElement(DashboardClientProvider, { client, children: createElement(DashboardCommandBindingProvider, { binding: view,
      children: createElement(RunReview, { selection: hosted?.parent ?? selection(revision) }) }) });
  }
  return { client, binding, commands, Harness, dayRefreshes: () => dayRefreshes, page: () => page, pauseRefresh: () => { refreshPaused = true; },
    recordedLookup: (mode: typeof recordedLookup) => { recordedLookup = mode; },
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

async function mountEditor(h: ReturnType<typeof editorWorld>) {
  vi.useFakeTimers();
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  await vi.waitFor(() => assert.ok(host.querySelector<HTMLInputElement>('input[name="contact.name"]')));
  return host;
}
function changeInput(host: HTMLElement, key: string, value: string) {
  const input = host.querySelector<HTMLInputElement>(`input[name="${key}"]`); assert.ok(input);
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value"); assert.ok(descriptor !== undefined && typeof descriptor.set === "function");
  descriptor.set.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
async function saveEdits() { await act(async () => { await vi.advanceTimersByTimeAsync(450); await vi.advanceTimersByTimeAsync(10); }); }
function button(host: HTMLElement, label: string) {
  const target = [...host.querySelectorAll("button")].find(button => button.textContent === label); assert.ok(target); return target;
}

it("does not offer Add record on an emergency-contact review", async () => {
  const host = await mountEditor(editorWorld());
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Add record"), false);
});

it.each([[0, false], [1, true]] as const)("edits a review hosted on a parent row at another revision only while the OCR run's version is current (lag %i, disabled %s)", async (lag, disabled) => {
  const h = editorWorld(false, true, { parent: parentRow(40), lag }), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Hosted Edit")); await saveEdits();
  assert.deepEqual(h.commands.map(request => request.family === "ocr-review" ? request.target.runId : request.family), disabled ? [] : [SOURCE_RUN_ID]);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, disabled);
  assert.equal(host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]?.disabled, disabled);
});

it("coalesces existing-record edits, confirms revision readback before approval and freezes approved inputs", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Add record"), false);
  await act(async () => {
    changeInput(host, "contact.name", "Draft"); changeInput(host, "contact.name", "Edited Contact");
    changeInput(host, "employee.employeeId", "10800000");
  });
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Edited Contact");
  const request = h.commands[0]; assert.ok(request.family === "ocr-review" && request.type === "correct-ocr-record");
  assert.equal(request.payload.assertedEid, "10800000");
  assert.equal(request.payload.fields.answers.find(answer => answer.path === "contact.name")?.state, "read");
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]; assert.ok(second);
  assert.equal(second.disabled, false);
  await act(async () => second.click());
  assert.equal(second.getAttribute("aria-checked"), "false");
  assert.equal(button(host, "Approve records").disabled, true);
  await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.equal(button(host, "Approve records").disabled, false);
  await act(async () => button(host, "Approve records").click());
  assert.equal(h.commands.length, 3);
  assert.equal(host.querySelectorAll("input").length, 0);
  assert.equal(h.page().ocr?.approvedSnapshots[0].records.length, 1);
});

it("retains an uncertain save across remount and checks its original command without sending it again", async () => {
  const h = editorWorld(true, false); let host = await mountEditor(h);
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Approve records"), false);
  await act(async () => changeInput(host, "contact.name", "Retained Edit"));
  await saveEdits();
  assert.ok(button(host, "Check result"));
  assert.equal(h.commands.length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  await act(async () => root?.unmount()); root = undefined; host.remove(); host = await mountEditor(h);
  await saveEdits();
  assert.ok(button(host, "Check result"));
  await act(async () => button(host, "Check result").click());
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.equal(h.commands.length, 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(ROW_REVISION_WAIT_MS * 2); });
  assert.equal(h.dayRefreshes(), 0);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Edit");
});

it("recovers a superseded uncertain save through historical proof and explicit draft discard without redispatch", async () => {
  const h = editorWorld(true); let host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Retained Original Edit")); await saveEdits();
  assert.equal(h.page().ocr?.revision.revision, 2);
  const original = h.commands[0];
  await act(async () => h.externalChange({ "contact.name": "Later Native Edit" }));
  assert.equal(h.page().ocr?.revision.revision, 3);
  await act(async () => button(host, "Check result").click()); await saveEdits();
  assert.ok(button(host, "Discard local changes"));
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Check result"), false);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Original Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove(); host = await mountEditor(h);
  await saveEdits();
  assert.ok(button(host, "Discard local changes"));
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Retained Original Edit");
  assert.deepEqual(h.binding.executor.retainedAttempts()[0].request, original);
  await act(async () => button(host, "Discard local changes").click()); await saveEdits();
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Later Native Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.equal(h.commands.length, 1);
  await act(async () => changeInput(host, "contact.name", "Deliberate New Edit")); await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.notEqual(h.commands[1].commandId, original.commandId);
  assert.ok(h.commands[1].family === "ocr-review");
  assert.equal(h.commands[1].target.expectedRevision, 3);
  assert.equal(h.commands.filter(request => request.commandId === original.commandId).length, 1);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Deliberate New Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
});

it.each(["missing", "mismatched-request", "mismatched-result"] as const)("keeps a superseded save uncertain when its recorded command is %s", async mode => {
  const h = editorWorld(true), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Unproven Edit")); await saveEdits();
  await act(async () => h.externalChange({ "contact.name": "Later Native Edit" }));
  h.recordedLookup(mode);
  await act(async () => button(host, "Check result").click()); await saveEdits();
  assert.ok(button(host, "Check result"));
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Discard local changes"), false);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Unproven Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(h.commands.length, 1);
  await act(async () => root?.unmount()); root = undefined; host.remove(); const reopened = await mountEditor(h); await saveEdits();
  assert.ok(button(reopened, "Check result"));
  assert.equal(h.commands.length, 1);
});

it("keeps zero selections editable and restores only the records selected at footer Discard", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  await act(async () => changeInput(host, "employee.employeeId", "10800000")); await saveEdits();
  const selections = () => [...host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')];
  await act(async () => selections()[1].click()); await saveEdits();
  await act(async () => selections()[0].click()); await saveEdits();
  assert.equal(button(host, "Approve records").disabled, true);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  await act(async () => selections()[0].click()); await saveEdits();
  await act(async () => button(host, "Discard").click()); await saveEdits();
  assert.equal(host.querySelectorAll("input").length, 0);
  const cards = host.querySelector('[aria-label="Record review cards"]'); assert.ok(cards);
  await act(async () => cards.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })));
  await saveEdits();
  assert.equal(selections()[0].getAttribute("aria-checked"), "true");
  assert.equal(selections()[1].getAttribute("aria-checked"), "false");
  assert.equal(button(host, "Approve records").disabled, false);
  assert.deepEqual(h.commands.map(request => request.type), ["correct-ocr-record", "discard-ocr-record", "discard-ocr-record", "restore-ocr-record", "discard-ocr-record", "restore-ocr-record"]);
});

it("drops the closed review's empty draft and its undo state after Discard settles", async () => {
  const h = editorWorld(); let host = await mountEditor(h);
  await act(async () => button(host, "Discard").click());
  await saveEdits(); await saveEdits();
  assert.equal(host.querySelectorAll("input").length, 0);
  const commands = h.commands.length;
  assert.ok(commands > 0);
  await act(async () => root?.unmount()); root = undefined; host.remove();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(h.Harness)));
  const cards = host.querySelector('[aria-label="Record review cards"]'); assert.ok(cards);
  await act(async () => cards.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true })));
  await saveEdits();
  assert.equal(h.commands.length, commands);
  const selections = [...host.querySelectorAll('[role="checkbox"]')];
  assert.ok(selections.length > 0);
  assert.ok(selections.every(selection => selection.getAttribute("aria-checked") === "false"));
});

it("starts a new draft from a refreshed review after an earlier save has settled", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "First Edit")); await saveEdits();
  await act(async () => h.externalChange());
  await act(async () => changeInput(host, "contact.name", "Current Edit")); await saveEdits();
  assert.equal(h.commands.length, 2);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Current Edit");
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
});

it("holds selection and approval closed until the displayed revision reaches confirmed native readback", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  h.pauseRefresh();
  const second = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[1]; assert.ok(second);
  await act(async () => second.click()); await saveEdits();
  assert.equal(h.commands.length, 1);
  assert.equal(second.disabled, true);
  assert.equal(button(host, "Approve records").disabled, true);
  await act(async () => second.click()); await saveEdits();
  assert.equal(h.commands.length, 1);
  await act(async () => h.resumeRefresh());
  assert.equal(second.getAttribute("aria-checked"), "false");
  assert.equal(second.disabled, false);
});

it("retains draft text and refuses automatic rebasing when another review revision wins", async () => {
  const h = editorWorld(), host = await mountEditor(h);
  await act(async () => changeInput(host, "contact.name", "Unsent Draft"));
  await act(async () => h.externalChange());
  await saveEdits();
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, true);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Unsent Draft");
  assert.equal(h.commands.length, 0);
  assert.equal(button(host, "Approve records").disabled, true);
});

it("keeps another client and person epoch separate from a retained uncertain edit on the same run ID", async () => {
  const first = editorWorld(true); let host = await mountEditor(first);
  await act(async () => changeInput(host, "contact.name", "Earlier Session"));
  await saveEdits(); assert.ok(button(host, "Check result"));
  await act(async () => root?.unmount()); root = undefined; host.remove(); const next = editorWorld(); host = await mountEditor(next);
  assert.equal(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.disabled, false);
  assert.notEqual(host.querySelector<HTMLInputElement>('input[name="contact.name"]')?.value, "Earlier Session");
  assert.equal([...host.querySelectorAll("button")].some(button => button.textContent === "Check result"), false);
  assert.equal(first.commands.length, 1); assert.equal(next.commands.length, 0);
});
