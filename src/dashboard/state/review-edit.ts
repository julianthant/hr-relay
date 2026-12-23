import type { ReviewPage } from "../../models/dashboard/run-detail.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import type { OcrReviewRevision } from "../../models/ocr/review.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import { editContactAddressDraft } from "../surfaces/run-detail/review/review-contact-address.js";
import type { LogSelection } from "../surfaces/run-detail/logs/log-selection-model.js";
import { hasReviewDraft, publishReview, type ReviewMemory } from "./ocr-review-command-state.js";
import { reviewFresh } from "./review-draft.js";
import type { DashboardDayState } from "./use-dashboard-day.js";

export type ReviewState = Readonly<{ state: "loading" | "loaded" | "failed"; page?: ReviewPage; refusal?: string }>;

export function servedRunRevision(page: ReviewPage | undefined, { row }: LogSelection, day: DashboardDayState["day"] | undefined): number | undefined {
  if (page === undefined || page.runId === row.runId) return row.rowRevision;
  return day?.state === "loaded" ? day.value.queueSurfaces.find(surface => surface.runId === page.runId && surface.parent?.runId === row.runId)?.rowRevision : undefined;
}

export function reviewFacts(
  client: DashboardClient,
  memory: ReviewMemory,
  resource: ReviewState,
  context: Readonly<{ binding: DashboardCommandBinding | undefined; runRevision: number | undefined }>,
) {
  const { attempt, draft } = memory, { binding, runRevision } = context, { page } = resource, review = page?.ocr;
  const served = binding?.scope.readOnlyReason === undefined && resource.state === "loaded" && binding?.scope.client === client && binding.authority.dayState.day.state === "loaded";
  const dirty = hasReviewDraft(draft), state = attempt?.state;
  const conflict = dirty && review !== undefined && draft.revision < review.revision.revision && state !== "pending" && state !== "uncertain";
  return { fresh: served && reviewFresh({ page, runRevision, confirmed: memory.confirmed }), dirty, held: state === "uncertain" || state === "conflict", conflict, blocked: state !== undefined && state !== "refused" };
}

function waitingRepairRecord({ attempt, draft }: ReviewMemory): string | undefined {
  return attempt?.state === "editing" ? Object.keys(draft?.fields ?? {})[0] : undefined;
}

function updateReviewField(memory: ReviewMemory, revision: OcrReviewRevision, { recordId, key, value }: {
  recordId: string; key: string; value: string;
}): void {
  const { draft, attempt } = memory;
  const waitingId = waitingRepairRecord(memory);
  const record = revision.records.find(candidate => candidate.recordId === recordId);
  if (record === undefined) throw new Error("RUN_REVIEW_RECORD_UNAVAILABLE");
  const fields = editContactAddressDraft(record, draft?.fields[recordId] ?? {}, key, value);
  memory.draft = { revision: draft?.revision ?? revision.revision, includes: draft?.includes ?? {},
    fields: { ...draft?.fields, [recordId]: { ...fields, [key]: value } } };
  if (attempt?.state === "refused" || waitingId === recordId) memory.attempt = undefined;
}

export function reviewActions(memory: ReviewMemory, page: ReviewPage | undefined, facts: ReturnType<typeof reviewFacts>, scheduleSave: () => void) {
  const { fresh, dirty, held, conflict, blocked } = facts, review = page?.ocr;
  const schedule = () => {
    scheduleSave();
    publishReview(memory);
  };
  const edit = (recordId: string, key: string, value: string) => {
    if (!fresh || conflict || held || review === undefined) return;
    updateReviewField(memory, review.revision, { recordId, key, value });
    schedule();
  };
  const include = (records: readonly { id: string; selected: boolean }[], discardReview = false) => {
    if (!fresh || blocked || dirty || review === undefined) return;
    memory.draft = { revision: review.revision.revision, fields: {}, includes: Object.fromEntries(records.map(record => [record.id, record.selected])) };
    if (discardReview) memory.discardedRecords = records.map(record => record.id);
    memory.attempt = undefined;
    schedule();
  };
  const discarded = memory.discardedRecords !== undefined && memory.discardedRecords.length > 0
    && memory.discardedRecords.every(id => review?.revision.records.find(record => record.recordId === id)?.discarded === true);
  const restore = () => {
    if (!discarded || memory.discardedRecords === undefined || !fresh || blocked || dirty) return;
    include(memory.discardedRecords.map(id => ({ id, selected: true })));
    memory.discardedRecords = undefined;
    publishReview(memory);
  };
  return { edit, include, restore, discarded };
}

function reviewFeedback({ attempt }: ReviewMemory, { conflict, dirty }: ReturnType<typeof reviewFacts>, position: number): string | undefined {
  if (conflict) return formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})).text;
  if (attempt?.state === "editing" && position > 0) return `Record ${position}: ${attempt.text}`;
  return attempt?.text ?? (dirty ? "Pending" : undefined);
}

function reviewReload(memory: ReviewMemory, conflict: boolean): (() => void) | undefined {
  if (!conflict && memory.attempt?.state !== "conflict" && memory.attempt?.state !== "refused") return undefined;
  return () => {
    memory.draft = undefined;
    memory.attempt = undefined;
    memory.discardedRecords = undefined;

    publishReview(memory);
    memory.binding?.authority.dayState.refresh();
  };
}

function discardRepair(memory: ReviewMemory, recordId: string, scheduleSave: () => void): void {
  const { draft } = memory;
  if (draft === undefined || memory.attempt?.state !== "editing") return;
  const fields = { ...draft.fields };
  delete fields[recordId];
  const remaining = { ...draft, fields };
  memory.draft = hasReviewDraft(remaining) ? remaining : undefined;
  memory.attempt = undefined;
  if (memory.draft !== undefined) scheduleSave();
  else memory.binding?.authority.dayState.refresh();
  publishReview(memory);
}

function reviewRecovery(memory: ReviewMemory, page: ReviewPage | undefined, facts: ReturnType<typeof reviewFacts>, scheduleSave: () => void) {
  const waitingId = facts.conflict ? undefined : waitingRepairRecord(memory);
  const position = (page?.ocr?.revision.records.findIndex(record => record.recordId === waitingId) ?? -1) + 1;
  return { feedback: reviewFeedback(memory, facts, position), repairRecordId: waitingId,
    reload: waitingId === undefined ? reviewReload(memory, facts.conflict) : () => discardRepair(memory, waitingId, scheduleSave) };
}

export function reviewControls(memory: ReviewMemory, page: ReviewPage | undefined, facts: ReturnType<typeof reviewFacts>, scheduleSave: () => void) {
  const { fresh, dirty, held, conflict, blocked } = facts, { draft } = memory;
  return { drafts: draft?.fields ?? {}, includes: draft?.includes ?? {},
    readOnly: page?.ocr?.editing?.state !== "available" || memory.confirmed?.approved === true, disabled: !fresh || conflict || held,
    actionsDisabled: !fresh || dirty || blocked, ...reviewRecovery(memory, page, facts, scheduleSave) };
}
