import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import { ReviewPageSchema, type ReviewPage } from "../../models/dashboard/run-detail.js";
import type { DashboardClient } from "../client/index.js";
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
import { createRowWait } from "./run-wiring-adapter.js";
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

export async function verifyOcrReviewEffect(client: DashboardClient, request: DashboardCommandRequest) {
  if (!(request.family === "ocr-review" || request.family === "gate" && request.type === "resolve-gate" && request.payload.ocrApproval !== undefined)) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
  const recorded = await client.ocrCommandResult(request.target.runId, request.commandId);
  if (recorded.state !== "recorded" || canonicalJsonStringify(recorded.request) !== canonicalJsonStringify(request)) return { state: "mismatch" as const, evidence: recorded };
  if (checkedCommandResult(request, recorded.result).state !== "applied") return { state: "mismatch" as const, evidence: recorded };
  const section = await client.runSection(request.target.runId, "review");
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

type ReviewDraftFields = Record<string, Record<string, string>>;
type ReviewDraft = { revision: number; fields: ReviewDraftFields; includes: Record<string, boolean> };
type ReviewAttempt = { actedOn?: number; request?: CommandRequest; captured?: Pick<ReviewDraft, "fields" | "includes">;
  state: "pending" | "uncertain" | "conflict" | "refused"; text: string };
interface ReviewMemory {
  draft?: ReviewDraft; attempt?: ReviewAttempt;
  confirmed?: { revision: number; approved: boolean }; discardedRecords?: readonly string[];
  binding?: DashboardCommandBinding;
  rowWait?: ReturnType<typeof createRowWait>;
  heldRevision?: number; awaited?: { revision: number; scope: object };
  version: number; listeners: Set<() => void>;
  readonly subscribe: (notify: () => void) => () => void;
  readonly prune: () => void;
}
const hasReviewDraft = (draft: ReviewDraft | undefined): draft is ReviewDraft => draft !== undefined && (Object.keys(draft.fields).length > 0 || Object.keys(draft.includes).length > 0);
const reviewMemories = new WeakMap<DashboardClient, WeakMap<object, Map<string, ReviewMemory>>>();
function reviewMemory(client: DashboardClient, runId: string, epoch: object | undefined, actor: string | undefined, day: string | undefined): ReviewMemory {
  let clients = reviewMemories.get(client);
  if (clients === undefined) { clients = new WeakMap(); reviewMemories.set(client, clients); }
  let memories = clients.get(epoch ?? client);
  if (memories === undefined) { memories = new Map(); clients.set(epoch ?? client, memories); }
  const key = JSON.stringify([actor, day, runId]), held = memories.get(key);
  if (held !== undefined) return held;
  const memory: ReviewMemory = {
    version: 0, listeners: new Set(),
    subscribe: notify => {
      memories.set(key, memory);
      memory.listeners.add(notify);
      return () => {
        memory.listeners.delete(notify);
        // StrictMode can unsubscribe and resubscribe within the same commit.
        queueMicrotask(memory.prune);
      };
    },
    prune: () => {
      if (memory.listeners.size > 0) return;
      memory.binding = undefined;
      if (memory.awaited === undefined && !hasReviewDraft(memory.draft) && memory.attempt?.state !== "pending" && memory.attempt?.state !== "uncertain"
        && memories.get(key) === memory) memories.delete(key);
    },
  };
  return memory;
}
function publishReview(memory: ReviewMemory): void {
  memory.version++;
  for (const notify of memory.listeners) notify();
  memory.prune();
}
function armRowWait(memory: ReviewMemory): void {
  const awaited = memory.awaited, held = memory.heldRevision;
  if (awaited === undefined || held !== undefined && held > awaited.revision) { memory.awaited = undefined; return; }
  (memory.rowWait ??= createRowWait()).wait(awaited.revision, held ?? awaited.revision, () => {
    if (memory.binding === undefined || memory.awaited !== awaited) return;
    memory.awaited = undefined;
    if (memory.binding.scope === awaited.scope) memory.binding.authority.dayState.refresh();
    memory.prune();
  });
}

export function reviewAttemptState(outcome: CommandOutcome): "uncertain" | "conflict" | "refused" {
  switch (commandAttemptView(outcome).view) {
    case "unknown": return "uncertain";
    case "conflict": return "conflict";
    case "superseded": return outcome.kind === "conflict" ? "conflict" : "refused";
    default: return "refused";
  }
}
type ReviewSend = { client: DashboardClient; memory: ReviewMemory; request: CommandRequest; captured?: Pick<ReviewDraft, "fields" | "includes">; check?: boolean };
async function sendReviewCommand({ client, memory, request, captured, check = false }: ReviewSend): Promise<void> {
  const start = memory.binding;
  if (start === undefined || start.scope.client !== client || memory.attempt?.state === "pending") return;
  const actedOn = check ? memory.attempt?.actedOn ?? memory.heldRevision : memory.heldRevision;
  memory.attempt = { actedOn, request, captured, state: "pending", text: "Pending" };
  publishReview(memory);
  const options = { scope: start.scope, readback: (input: DashboardCommandRequest) => verifyOcrReviewEffect(client, input) };
  let outcome = check ? await start.executor.check(request.commandId, { ...options, observe: async input => {
    if (!(input.family === "ocr-review" || input.family === "gate")) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
    const result = await client.ocrCommandResult(input.target.runId, input.commandId);
    if (result.state !== "recorded" || canonicalJsonStringify(result.request) !== canonicalJsonStringify(input)) return undefined;
    return result.result;
  } }) : await start.executor.execute(request, options);
  const confirmed = outcome.kind === "confirmed";
  if (outcome.kind === "confirmed") {
    const saved = ReviewPageSchema.parse(outcome.readback);
    if (saved.ocr === undefined) throw new Error("RUN_REVIEW_OCR_UNAVAILABLE");
    memory.confirmed = { revision: saved.ocr.revision.revision, approved: saved.ocr.approvedSnapshots.length > 0 };
    if (request.family === "ocr-review" && saved.ocr.revision.revision > request.target.expectedRevision + 1) {
      outcome = { ...outcome, kind: "conflict", feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})) };
    } else {
      if (memory.draft !== undefined) {
        const fields = Object.fromEntries(Object.entries(memory.draft.fields).flatMap(([id, values]) => {
          const remaining = Object.fromEntries(Object.entries(values).filter(([key, value]) => captured?.fields[id]?.[key] !== value));
          return Object.keys(remaining).length > 0 ? [[id, remaining]] : [];
        }));
        const includes = Object.fromEntries(Object.entries(memory.draft.includes).filter(([id, value]) => captured?.includes[id] !== value));
        memory.draft = Object.keys(fields).length > 0 || Object.keys(includes).length > 0
          ? { revision: saved.ocr.revision.revision, fields, includes } : undefined;
      }
      memory.attempt = undefined;
    }
  }
  if (outcome.kind !== "confirmed") memory.attempt = { actedOn, request, captured, state: reviewAttemptState(outcome), text: outcome.feedback.text };
  if (confirmed && actedOn !== undefined) memory.awaited = { revision: actedOn, scope: start.scope };
  publishReview(memory);
  if (memory.listeners.size > 0) {
    memory.binding?.feedback(outcome);
    armRowWait(memory);
  }
}
export function useOcrReviewEditor(client: DashboardClient, selection: LogSelection, binding: DashboardCommandBinding | undefined) {
  const resource = useRunReview(client, selection, binding), reviewRunId = resource.page?.runId ?? selection.row.runId;
  const memory = useMemo(() => reviewMemory(client, reviewRunId, binding?.authority.epoch, binding?.scope.actorId, binding?.authority.day),
    [client, reviewRunId, binding?.authority.epoch, binding?.scope.actorId, binding?.authority.day]);
  const snapshot = useCallback(() => memory.version, [memory]);
  useSyncExternalStore(memory.subscribe, snapshot, snapshot);
  const { attempt, draft } = memory, page = resource.page, review = page?.ocr, day = binding?.authority.dayState.day;
  const runRevision = page === undefined || page.runId === selection.row.runId ? selection.row.rowRevision : day?.state === "loaded"
    ? day.value.queueSurfaces.find(surface => surface.runId === page.runId && surface.parent?.runId === selection.row.runId)?.rowRevision : undefined;
  useEffect(() => { memory.binding = binding; memory.heldRevision = runRevision; if (runRevision !== undefined) memory.rowWait?.observe(runRevision); armRowWait(memory); }, [memory, binding, runRevision]);
  const fresh = resource.state === "loaded" && binding?.scope.client === client && day?.state === "loaded"
    && review?.editing?.state === "available" && runRevision !== undefined && review.editing.runVersion === runRevision
    && (memory.confirmed === undefined || !memory.confirmed.approved && review.revision.revision >= memory.confirmed.revision);
  const dirty = hasReviewDraft(draft), blocked = attempt !== undefined && attempt.state !== "refused";
  const conflict = dirty && review !== undefined && draft.revision < review.revision.revision
    && attempt?.state !== "pending" && attempt?.state !== "uncertain";
  const send = useCallback((request: CommandRequest, captured?: Pick<ReviewDraft, "fields" | "includes">, check = false) => sendReviewCommand({ client, memory, request, captured, check }), [client, memory]);
  const save = useCallback(() => {
    if (!fresh || !dirty || blocked || conflict || draft === undefined || page === undefined || review === undefined || binding === undefined
      || draft.revision !== review.revision.revision || attempt?.state === "refused") return;
    const first = Object.entries(draft.fields)[0], include = Object.entries(draft.includes)[0];
    let request: CommandRequest;
    try {
      const mutation = first === undefined ? { type: include[1] ? "restore-ocr-record" : "discard-ocr-record", payload: { recordId: include[0] } }
        : { type: "correct-ocr-record", payload: correctedOcrRecord(page, first[0], first[1]) };
      request = parseCommand({ family: "ocr-review", ...mutation, commandId: crypto.randomUUID(), requestedBy: binding.scope.actorId,
        requestedAt: binding.authority.now(), source: "dashboard", target: { runId: page.runId, expectedRevision: review.revision.revision } });
    } catch {
      memory.attempt = { state: "refused", text: formatErrorCatalogFailure(createErrorCatalogFailure("OCR_REVIEW_REFUSED", {})).text };
      publishReview(memory);
      return;
    }
    void send(request, { fields: first === undefined ? {} : { [first[0]]: first[1] }, includes: first !== undefined ? {} : { [include[0]]: include[1] } });
  }, [fresh, dirty, blocked, conflict, draft, page, review, binding, attempt?.state, memory, send]);
  useEffect(() => {
    if (!dirty) return;
    const timer = setTimeout(save, draft !== undefined && Object.keys(draft.fields).length > 0 ? 400 : 0);
    return () => clearTimeout(timer);
  }, [dirty, draft, save]);
  const edit = (recordId: string, key: string, value: string) => {
    if (!fresh || conflict || attempt?.state === "uncertain" || attempt?.state === "conflict" || review === undefined) return;
    memory.draft = { revision: draft?.revision ?? review.revision.revision, includes: draft?.includes ?? {},
      fields: { ...draft?.fields, [recordId]: { ...draft?.fields[recordId], [key]: value } } };
    if (attempt?.state === "refused") memory.attempt = undefined;
    publishReview(memory);
  };
  const include = (records: readonly { id: string; selected: boolean }[], discardReview = false) => {
    if (!fresh || blocked || dirty || review === undefined) return;
    memory.draft = { revision: review.revision.revision, fields: {}, includes: Object.fromEntries(records.map(record => [record.id, record.selected])) };
    if (discardReview) memory.discardedRecords = records.map(record => record.id);
    memory.attempt = undefined;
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
  return { ...resource, drafts: draft?.fields ?? {}, includes: draft?.includes ?? {}, edit, include, approve, restore, discarded, flush: save,
    readOnly: review?.editing?.state !== "available" || memory.confirmed?.approved === true, disabled: !fresh || conflict || attempt?.state === "uncertain" || attempt?.state === "conflict",
    actionsDisabled: !fresh || dirty || blocked, feedback: conflict ? formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})).text : attempt?.text ?? (dirty ? "Pending" : undefined),
    reload: conflict || attempt?.state === "conflict" || attempt?.state === "refused" ? () => {
      memory.draft = undefined; memory.attempt = undefined; memory.discardedRecords = undefined;
      publishReview(memory); memory.binding?.authority.dayState.refresh();
    } : undefined,
    check: attempt?.state === "uncertain" && attempt.request !== undefined ? () => { const request = attempt.request; if (request !== undefined) void send(request, attempt.captured, true); } : undefined };
}
