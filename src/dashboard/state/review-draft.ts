import { ReviewPageSchema, type ReviewPage } from "../../models/dashboard/run-detail.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../models/failures/error-catalog.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest } from "../../models/ocr/review.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { OcrApprovalReferenceSchema } from "../../models/workflows/ocr/result.js";
import type { CommandRequest } from "../../rules/commands/commands.js";
import { parseCommand } from "../../rules/commands/parse-command.js";
import type { CommandOutcome } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import { assertContactAddressRepair, contactApprovalBlocker } from "../surfaces/run-detail/review/review-contact-address.js";
import { correctedOcrRecord, supportsContactAddressReview } from "../surfaces/run-detail/review/review-model.js";
import { hasReviewDraft, type ReviewCapture, type ReviewDraft, type ReviewMemory } from "./ocr-review-command-state.js";

interface SendableDraft {
  readonly binding: DashboardCommandBinding;
  readonly page: ReviewPage;
  readonly draft: ReviewDraft;
  readonly revision: number;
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

export function acceptConfirmedReview(memory: ReviewMemory, request: CommandRequest, captured: ReviewCapture | undefined, outcome: Extract<CommandOutcome, { kind: "confirmed" }>): CommandOutcome {
  const saved = ReviewPageSchema.parse(outcome.readback);
  if (saved.ocr === undefined) throw new Error("RUN_REVIEW_OCR_UNAVAILABLE");
  const { revision } = saved.ocr.revision;
  memory.confirmed = { revision, approved: saved.ocr.approvedSnapshots.length > 0 };
  if (request.family === "ocr-review" && revision > request.target.expectedRevision + 1) {
    return { ...outcome, kind: "conflict", feedback: formatErrorCatalogFailure(createErrorCatalogFailure("COMMAND_CONFLICT", {})) };
  }
  if (memory.draft !== undefined) memory.draft = remainingDraft(memory.draft, captured, revision);
  if (saved.runId === memory.runId) memory.page = saved;
  memory.attempt = undefined;
  return outcome;
}

type ReviewFreshness = { page: ReviewPage | undefined; runRevision: number | undefined; confirmed: ReviewMemory["confirmed"] };
export function reviewFresh({ page, runRevision, confirmed }: ReviewFreshness): boolean {
  const review = page?.ocr;
  return review?.editing?.state === "available" && runRevision !== undefined && review.editing.runVersion === runRevision
    && (confirmed === undefined || !confirmed.approved && review.revision.revision >= confirmed.revision);
}

export function sendableDraft(client: DashboardClient, memory: ReviewMemory): SendableDraft | undefined {
  const { binding, page, draft } = memory, revision = page?.ocr?.revision.revision;
  if (binding === undefined || binding.scope.readOnlyReason !== undefined || binding.scope.client !== client
    || page === undefined || revision === undefined || !hasReviewDraft(draft) || memory.attempt !== undefined) return undefined;
  if (draft.revision !== revision) return undefined;
  const runRevision = binding.authority.dayState.queueRowRevision(memory.runId);
  return reviewFresh({ page, runRevision, confirmed: memory.confirmed }) ? { binding, page, draft, revision } : undefined;
}

function draftCorrection(page: ReviewPage, [recordId, values]: [string, Record<string, string>]) {
  const payload = correctedOcrRecord(page, recordId, values);
  const record = page.ocr?.revision.records.find(candidate => candidate.recordId === recordId);
  if (record !== undefined) assertContactAddressRepair(record, values, payload);
  return { type: "correct-ocr-record", payload };
}

export function draftRequest({ binding, page, draft, revision }: SendableDraft): { readonly request: CommandRequest; readonly captured: ReviewCapture } {
  const first = Object.entries(draft.fields)[0], include = Object.entries(draft.includes)[0];
  const mutation = first === undefined ? { type: include[1] ? "restore-ocr-record" : "discard-ocr-record", payload: { recordId: include[0] } }
    : draftCorrection(page, first);
  const request = parseCommand({ family: "ocr-review", ...mutation, commandId: crypto.randomUUID(), requestedBy: binding.scope.actorId,
    requestedAt: binding.authority.now(), source: "dashboard", target: { runId: page.runId, expectedRevision: revision } });
  return { request, captured: first === undefined ? { fields: {}, includes: { [include[0]]: include[1] } } : { fields: { [first[0]]: first[1] }, includes: {} } };
}

export function approvalRequest(binding: DashboardCommandBinding, page: ReviewPage): CommandRequest | undefined {
  const review = page.ocr;
  if (review?.approval === undefined) return undefined;
  const selected = review.revision.records.filter(record => !record.discarded);
  if (supportsContactAddressReview(review.revision.seed.review.formType) && (selected.length === 0
    || selected.some(record => record.assertedEid === null || record.fields.blockingPaths.length > 0 || contactApprovalBlocker(record) !== undefined))) return undefined;
  const commandId = crypto.randomUUID(), requestedAt = binding.authority.now();
  const snapshot = OcrApprovedSnapshotSchema.parse({ snapshotId: commandId, sourceRunId: page.runId, revision: review.revision.revision,
    reviewDigest: review.digest, selectedRecordIds: selected.map(record => record.recordId), records: selected,
    approvedBy: binding.scope.actorId, approvedAt: requestedAt });
  return parseCommand({ commandId, requestedAt, requestedBy: binding.scope.actorId, source: "dashboard", family: "gate", type: "resolve-gate",
    target: review.approval, payload: { result: { schemaHash: deriveSchemaHash(OcrApprovalReferenceSchema, "output"), value: {
      snapshotId: commandId, sourceRunId: page.runId, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) } },
    ocrApproval: { expectedRevision: snapshot.revision, reviewDigest: review.digest, selectedRecordIds: snapshot.selectedRecordIds } } });
}
