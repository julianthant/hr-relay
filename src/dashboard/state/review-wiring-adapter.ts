import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import { ReviewPageSchema, type ReviewPage } from "../../models/dashboard/run-detail.js";
import { unslottedReads, type DashboardClient } from "../client/index.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { type CommandRequest, type DashboardCommandRequest } from "../../rules/commands/commands.js";
import { parseCommand } from "../../rules/commands/parse-command.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest, operatorOcrRecordId, blankOperatorOcrFields } from "../../models/ocr/review.js";
import { OcrApprovalReferenceSchema } from "../../models/workflows/ocr/result.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { correctedOcrRecord } from "../surfaces/run-detail/review/review-model.js";
import { bindReviewOwner, hasReviewDraft, oweRowRefresh, publishReview, reviewMemory, watchReviewRow, type ReviewCapture, type ReviewDraft, type ReviewMemory } from "./ocr-review-command-state.js";
import { checkedCommandResult } from "../client/commands/shared-commands.js";

type ReviewState = Readonly<{ state: "loading" | "loaded" | "failed"; page?: ReviewPage; error?: string }>;

export async function readRunReview(client: Pick<DashboardClient, "runDetail" | "runSection">, selection: LogSelection, signal: AbortSignal, hostedRunIds: readonly string[] = []): Promise<ReviewPage> {
  const { row } = selection;
  const detail = await client.runDetail(row.runId, signal);
  if (detail.runId !== row.runId || detail.header.workflowId !== row.workflowId || detail.header.traceId !== row.traceId
    || detail.header.attempt !== row.attempt || detail.rowRevision !== row.rowRevision || !detail.availableSections.includes("review")) {
    throw new Error("RUN_REVIEW_IDENTITY_MISMATCH");
  }
  signal.throwIfAborted();
  const section = await client.runSection(row.runId, "review", undefined, signal, hostedRunIds);
  if (section.section !== "review" || section.payload.runId !== row.runId && !hostedRunIds.includes(section.payload.runId)) throw new Error("RUN_REVIEW_IDENTITY_MISMATCH");
  return section.payload;
}

export function useRunReview(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined) {
  const { row } = selection;
  const dayResource = binding?.authority.dayState.day;
  const hostedKey = dayResource?.state === "loaded"
    ? dayResource.value.queueSurfaces
      .filter(surface => surface.parent?.runId === row.runId && surface.parent.visibility !== "inline" && surface.availableSections.includes("review"))
      .map(surface => `${surface.runId}@${String(surface.rowRevision)}`).join(",")
    : "";
  const request = useMemo(() => ({ client, selection: { row, workflowLabel: selection.workflowLabel }, hostedRunIds: hostedKey === "" ? [] : hostedKey.split(",").map(key => key.split("@")[0]),
    runId: row.runId, revision: row.rowRevision, epoch: binding?.authority.epoch,
    actor: binding?.scope.actorId, day: binding?.authority.day, dayRequest: binding?.authority.dayState.request,
    dayState: binding?.authority.dayState.day.state }),
  [client, row, selection.workflowLabel, hostedKey, binding?.authority.epoch, binding?.scope.actorId, binding?.authority.day,
    binding?.authority.dayState.request, binding?.authority.dayState.day.state]);
  const current = useRef(request);
  current.current = request;
  const [settled, setSettled] = useState<{ request: typeof request; value: ReviewState }>({ request, value: { state: "loading" } });
  const sameOwner = settled.request.client === client && settled.request.runId === row.runId
    && settled.request.epoch === request.epoch && settled.request.actor === request.actor && settled.request.day === request.day;
  const value: ReviewState = settled.request === request ? settled.value : { state: "loading", ...(sameOwner && settled.value.page ? { page: settled.value.page } : {}) };
  useEffect(() => {
    if (request.dayState !== undefined && request.dayState !== "loaded") return;
    const controller = new AbortController();
    void readRunReview(client, request.selection, controller.signal, request.hostedRunIds).then(page => {
      if (current.current === request && !controller.signal.aborted) setSettled({ request, value: { state: "loaded", page } });
    }, () => {
      if (current.current !== request || controller.signal.aborted) return;
      const error = formatErrorCatalogFailure(createErrorCatalogFailure("OCR_REVIEW_REFUSED", {})).text;
      setSettled(previous => ({ request, value: { state: "failed", error,
        ...(previous.request.client === client && previous.request.runId === row.runId && previous.request.epoch === request.epoch
          && previous.request.actor === request.actor && previous.request.day === request.day && previous.value.page ? { page: previous.value.page } : {}) } }));
    });
    return () => controller.abort();
  }, [client, request, row.runId]);
  return value;
}

const sameOcrIntent = (recorded: DashboardCommandRequest, sent: DashboardCommandRequest): boolean => canonicalJsonStringify({ ...recorded, requestedAt: sent.requestedAt }) === canonicalJsonStringify(sent);
export async function verifyOcrReviewEffect(client: DashboardClient, request: DashboardCommandRequest) {
  if (!(request.family === "ocr-review" || request.family === "gate" && request.type === "resolve-gate" && request.payload.ocrApproval !== undefined)) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
  const recorded = await client.ocrCommandResult(request.target.runId, request.commandId);
  if (recorded.state !== "recorded" || !sameOcrIntent(recorded.request, request)) return { state: "mismatch" as const, evidence: recorded };
  if (checkedCommandResult(request, recorded.result).state !== "applied") return { state: "mismatch" as const, evidence: recorded };
  const section = await (unslottedReads(client) ?? client).runSection(request.target.runId, "review");
  if (section.section !== "review" || section.payload.runId !== request.target.runId || section.payload.ocr === undefined) return { state: "mismatch" as const, evidence: section };
  const page = section.payload, review = section.payload.ocr;
  if (request.family === "gate") {
    const snapshot = review.approvedSnapshots.find(snapshot => snapshot.snapshotId === request.commandId);
    return snapshot !== undefined && canonicalJsonStringify(request.payload.result.value) === canonicalJsonStringify({ snapshotId: snapshot.snapshotId,
      sourceRunId: snapshot.sourceRunId, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) })
      ? { state: "matched" as const, evidence: page } : { state: "mismatch" as const, evidence: page };
  }
  if (review.revision.revision > request.target.expectedRevision + 1) return { state: "matched" as const, evidence: page };
  const recordId = request.type === "add-ocr-record" ? operatorOcrRecordId(review.revision.seed, request.commandId) : request.payload.recordId;
  const record = review.revision.records.find(record => record.recordId === recordId);
  const effect = request.type === "add-ocr-record" ? record !== undefined && record.discarded && record.assertedEid === null
    && record.provenance?.commandId === request.commandId && canonicalJsonStringify(record.provenance.pages) === canonicalJsonStringify(request.payload.pages)
    && canonicalJsonStringify(record.fields) === canonicalJsonStringify(blankOperatorOcrFields(review.revision.seed, request.payload.pages, record.provenance.createdAt))
    : request.type === "correct-ocr-record" ? record !== undefined && canonicalJsonStringify({ recordId: record.recordId, fields: record.fields,
      assertedEid: record.assertedEid, ...(request.payload.pages === undefined ? {} : { pages: record.provenance?.pages }) }) === canonicalJsonStringify(request.payload)
      : record?.discarded === (request.type === "discard-ocr-record");
  return review.revision.revision === request.target.expectedRevision + 1 && review.revision.origin.kind === "command"
    && review.revision.origin.commandId === request.commandId && effect ? { state: "matched" as const, evidence: page } : { state: "mismatch" as const, evidence: page };
}

export function reviewAttemptState(outcome: CommandOutcome): "uncertain" | "conflict" | "refused" {
  switch (commandAttemptView(outcome).view) {
    case "unknown": return "uncertain";
    case "conflict": return "conflict";
    case "superseded": return outcome.kind === "conflict" ? "conflict" : "refused";
    default: return "refused";
  }
}
function remainingDraft(draft: ReviewDraft, captured: ReviewCapture | undefined, revision: number): ReviewDraft | undefined {
  const fields = Object.fromEntries(Object.entries(draft.fields).flatMap(([id, values]) => {
    const remaining = Object.fromEntries(Object.entries(values).filter(([key, value]) => captured?.fields[id]?.[key] !== value));
    return Object.keys(remaining).length > 0 ? [[id, remaining]] : [];
  }));
  const includes = Object.fromEntries(Object.entries(draft.includes).filter(([id, value]) => captured?.includes[id] !== value));
  return Object.keys(fields).length > 0 || Object.keys(includes).length > 0 ? { revision, fields, includes } : undefined;
}
function watchConfirmedRow(client: DashboardClient, memory: ReviewMemory, actedOn: number | undefined): void {
  const dayState = memory.binding?.authority.dayState;
  if (actedOn === undefined || dayState === undefined) return;
  watchReviewRow(memory, dayState, () => resumeReviewSave(client, memory));
  oweRowRefresh(memory, actedOn);
}
type ReviewSend = { client: DashboardClient; memory: ReviewMemory; request: CommandRequest; captured?: ReviewCapture; check?: boolean };
async function sendReviewCommand({ client, memory, request, captured, check = false }: ReviewSend): Promise<void> {
  const start = memory.binding;
  if (start === undefined || start.scope.client !== client || memory.attempt?.state === "pending") return;
  const served = start.authority.dayState.queueRowRevision(memory.runId), actedOn = check ? memory.attempt?.actedOn ?? served : served;
  memory.attempt = { actedOn, request, captured, state: "pending", text: "Pending" };
  publishReview(memory);
  const options = { scope: start.scope, readback: (input: DashboardCommandRequest) => verifyOcrReviewEffect(client, input) };
  let outcome = check ? await start.executor.check(request.commandId, { ...options, observe: async input => {
    if (!(input.family === "ocr-review" || input.family === "gate")) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
    const result = await client.ocrCommandResult(input.target.runId, input.commandId);
    return result.state === "recorded" && sameOcrIntent(result.request, input) ? result.result : undefined;
  } }) : await start.executor.execute(request, options);
  const confirmed = outcome.kind === "confirmed";
  if (outcome.kind === "confirmed") {
    const saved = ReviewPageSchema.parse(outcome.readback);
    if (saved.ocr === undefined) throw new Error("RUN_REVIEW_OCR_UNAVAILABLE");
    memory.confirmed = { revision: saved.ocr.revision.revision, approved: saved.ocr.approvedSnapshots.length > 0 };
    if (request.family === "ocr-review" && saved.ocr.revision.revision > request.target.expectedRevision + 1) {
      outcome = { ...outcome, kind: "conflict", feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})) };
    } else {
      if (memory.draft !== undefined) memory.draft = remainingDraft(memory.draft, captured, saved.ocr.revision.revision);
      if (saved.runId === memory.runId) memory.page = saved;
      memory.attempt = undefined;
    }
  }
  if (outcome.kind !== "confirmed") memory.attempt = { actedOn, request, captured, state: reviewAttemptState(outcome), text: outcome.feedback.text };
  if (confirmed) watchConfirmedRow(client, memory, actedOn);
  publishReview(memory);
  if (memory.listeners.size > 0) memory.binding?.feedback(outcome);
  resumeReviewSave(client, memory);
}
type ReviewFreshness = { page: ReviewPage | undefined; runRevision: number | undefined; confirmed: ReviewMemory["confirmed"] };
function reviewFresh({ page, runRevision, confirmed }: ReviewFreshness): boolean {
  const review = page?.ocr;
  return review?.editing?.state === "available" && runRevision !== undefined && review.editing.runVersion === runRevision
    && (confirmed === undefined || !confirmed.approved && review.revision.revision >= confirmed.revision);
}
function sendableDraft(client: DashboardClient, memory: ReviewMemory) {
  const { binding, page, draft } = memory, review = page?.ocr;
  if (binding === undefined || binding.scope.client !== client || page === undefined || review === undefined || !hasReviewDraft(draft) || memory.attempt !== undefined) return undefined;
  if (draft.revision !== review.revision.revision) return undefined;
  const runRevision = binding.authority.dayState.queueRowRevision(memory.runId);
  return reviewFresh({ page, runRevision, confirmed: memory.confirmed }) ? { binding, page, draft, revision: review.revision.revision } : undefined;
}
function saveReviewDraft(client: DashboardClient, memory: ReviewMemory): void {
  const sendable = sendableDraft(client, memory);
  if (sendable === undefined) return;
  const { binding, page, draft, revision } = sendable;
  const first = Object.entries(draft.fields)[0], include = Object.entries(draft.includes)[0];
  let request: CommandRequest;
  try {
    const mutation = first === undefined ? { type: include[1] ? "restore-ocr-record" : "discard-ocr-record", payload: { recordId: include[0] } }
      : { type: "correct-ocr-record", payload: correctedOcrRecord(page, first[0], first[1]) };
    request = parseCommand({ family: "ocr-review", ...mutation, commandId: crypto.randomUUID(), requestedBy: binding.scope.actorId,
      requestedAt: binding.authority.now(), source: "dashboard", target: { runId: page.runId, expectedRevision: revision } });
  } catch {
    memory.attempt = { state: "refused", text: formatErrorCatalogFailure(createErrorCatalogFailure("OCR_REVIEW_REFUSED", {})).text };
    publishReview(memory);
    return;
  }
  void sendReviewCommand({ client, memory, request, captured: { fields: first === undefined ? {} : { [first[0]]: first[1] }, includes: first !== undefined ? {} : { [include[0]]: include[1] } } });
}
function flushReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  clearTimeout(memory.saveTimer);
  memory.saveTimer = undefined;
  saveReviewDraft(client, memory);
  memory.prune();
}
function resumeReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  if (memory.saveTimer === undefined && sendableDraft(client, memory) !== undefined) scheduleReviewSave(client, memory);
}
function scheduleReviewSave(client: DashboardClient, memory: ReviewMemory): void {
  clearTimeout(memory.saveTimer);
  if (memory.binding !== undefined) watchReviewRow(memory, memory.binding.authority.dayState, () => resumeReviewSave(client, memory));
  const delay = memory.draft !== undefined && Object.keys(memory.draft.fields).length > 0 ? 400 : 0;
  memory.saveTimer = setTimeout(() => flushReviewSave(client, memory), delay);
}
export const followReviewBinding = (client: DashboardClient, binding: DashboardCommandBinding): void =>
  bindReviewOwner({ client, epoch: binding.authority.epoch, actor: binding.scope.actorId, day: binding.authority.day }, binding, owned => resumeReviewSave(client, owned));
export function useOcrReviewEditor(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined) {
  const resource = useRunReview(client, selection, binding), reviewRunId = resource.page?.runId ?? selection.row.runId;
  const memory = useMemo(() => reviewMemory({ client, runId: reviewRunId, epoch: binding?.authority.epoch, actor: binding?.scope.actorId, day: binding?.authority.day }),
    [client, reviewRunId, binding?.authority.epoch, binding?.scope.actorId, binding?.authority.day]);
  const snapshot = useCallback(() => memory.version, [memory]);
  useSyncExternalStore(memory.subscribe, snapshot, snapshot);
  const { attempt, draft } = memory, page = resource.page, review = page?.ocr, day = binding?.authority.dayState.day;
  const runRevision = page === undefined || page.runId === selection.row.runId ? selection.row.rowRevision : day?.state === "loaded"
    ? day.value.queueSurfaces.find(surface => surface.runId === page.runId && surface.parent?.runId === selection.row.runId)?.rowRevision : undefined;
  const fresh = resource.state === "loaded" && binding?.scope.client === client && day?.state === "loaded" && reviewFresh({ page, runRevision, confirmed: memory.confirmed });
  const dirty = hasReviewDraft(draft), blocked = attempt !== undefined && attempt.state !== "refused", loadedPage = resource.state === "loaded" ? page : undefined;
  const conflict = dirty && review !== undefined && draft.revision < review.revision.revision
    && attempt?.state !== "pending" && attempt?.state !== "uncertain";
  useEffect(() => {
    memory.binding = binding;
    if (loadedPage?.ocr !== undefined && loadedPage.runId === memory.runId && (memory.page?.ocr?.revision.revision ?? -1) <= loadedPage.ocr.revision.revision) memory.page = loadedPage;
    resumeReviewSave(client, memory);
  }, [client, memory, binding, loadedPage, runRevision, fresh]);
  const send = useCallback((request: CommandRequest, captured?: ReviewCapture, check = false) => sendReviewCommand({ client, memory, request, captured, check }), [client, memory]);
  const edit = (recordId: string, key: string, value: string) => {
    if (!fresh || conflict || attempt?.state === "uncertain" || attempt?.state === "conflict" || review === undefined) return;
    memory.draft = { revision: draft?.revision ?? review.revision.revision, includes: draft?.includes ?? {},
      fields: { ...draft?.fields, [recordId]: { ...draft?.fields[recordId], [key]: value } } };
    if (attempt?.state === "refused") memory.attempt = undefined;
    scheduleReviewSave(client, memory);
    publishReview(memory);
  };
  const include = (records: readonly { id: string; selected: boolean }[], discardReview = false) => {
    if (!fresh || blocked || dirty || review === undefined) return;
    memory.draft = { revision: review.revision.revision, fields: {}, includes: Object.fromEntries(records.map(record => [record.id, record.selected])) };
    if (discardReview) memory.discardedRecords = records.map(record => record.id);
    memory.attempt = undefined;
    scheduleReviewSave(client, memory);
    publishReview(memory);
  };
  const discarded = memory.discardedRecords !== undefined && memory.discardedRecords.length > 0
    && memory.discardedRecords.every(id => review?.revision.records.find(record => record.recordId === id)?.discarded === true);
  const restore = () => {
    if (!discarded || memory.discardedRecords === undefined || !fresh || blocked || dirty) return;
    include(memory.discardedRecords.map(id => ({ id, selected: true })));
    memory.discardedRecords = undefined;
    publishReview(memory);
  };
  const approve = () => {
    if (!fresh || dirty || blocked || review?.approval === undefined || binding === undefined || page === undefined) return;
    const commandId = crypto.randomUUID(), requestedAt = binding.authority.now();
    const selected = review.revision.records.filter(record => !record.discarded);
    const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: page.runId, revision: review.revision.revision,
      reviewDigest: review.digest, selectedRecordIds: selected.map(record => record.recordId), records: selected,
      approvedBy: binding.scope.actorId, approvedAt: requestedAt });
    void send(parseCommand({ commandId, requestedAt, requestedBy: binding.scope.actorId, source: "dashboard", family: "gate", type: "resolve-gate",
      target: review.approval, payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: {
        snapshotId: commandId, sourceRunId: page.runId, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) } },
      ocrApproval: { expectedRevision: snapshot.revision, reviewDigest: review.digest, selectedRecordIds: snapshot.selectedRecordIds } } }));
  };
  return { ...resource, drafts: draft?.fields ?? {}, includes: draft?.includes ?? {}, edit, include, approve, restore, discarded, flush: () => flushReviewSave(client, memory),
    readOnly: review?.editing?.state !== "available" || memory.confirmed?.approved === true, disabled: !fresh || conflict || attempt?.state === "uncertain" || attempt?.state === "conflict",
    actionsDisabled: !fresh || dirty || blocked, feedback: conflict ? formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})).text : attempt?.text ?? (dirty ? "Pending" : undefined),
    reload: conflict || attempt?.state === "conflict" || attempt?.state === "refused" ? () => {
      memory.draft = undefined; memory.attempt = undefined; memory.discardedRecords = undefined;
      publishReview(memory); memory.binding?.authority.dayState.refresh();
    } : undefined,
    check: attempt?.state === "uncertain" && attempt.request !== undefined ? () => { const request = attempt.request; if (request !== undefined) void send(request, attempt.captured, true); } : undefined };
}
