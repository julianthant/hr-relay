import { contactSelectionBlockers } from "./review-contact-address.js";
import type { ReviewPage } from "../../../../models/dashboard/run-detail.js";
import type { useOcrReviewEditor } from "../../../state/review-wiring-adapter.js";
import { supportsContactAddressReview } from "./review-model.js";
import type { RecordReviewActions, RecordReviewCard } from "./review-record-model.js";

export type OcrEditor = ReturnType<typeof useOcrReviewEditor>;
type OcrReview = (ReviewPage extends { readonly ocr?: infer Review } ? Review : never) | undefined;

export function approvalSummary(review: OcrReview, includes: Readonly<Record<string, boolean>>) {
  const selected = review?.revision.records.filter(record => includes[record.recordId] ?? !record.discarded) ?? [];
  const supportsContactAddress = review !== undefined && supportsContactAddressReview(review.revision.seed.review.formType);
  const contactBlockers = contactSelectionBlockers(supportsContactAddress ? selected : []);
  const ready = selected.filter(record => record.assertedEid !== null && record.fields.blockingPaths.length === 0
    && !contactBlockers.has(record.recordId)).length;
  return { selectedCount: ready, error: ready !== selected.length ? "Resolve the selected records before approval." : undefined, contactBlockers };
}

export function reviewActions(resource: OcrEditor, cards: readonly RecordReviewCard[], review: OcrReview): RecordReviewActions {
  return {
    onEditField: resource.edit, onCommit: resource.flush, onChange: record => {
      const current = cards.find(card => card.record.id === record.id)?.record;
      if (record.manualEntry && current !== undefined && record.page !== current.page) resource.edit(record.id, "sourcePage", String(record.page));
      else resource.include([{ id: record.id, selected: record.selected }]);
    },
    onApprove: review?.approval === undefined ? undefined : resource.approve,
    onDiscard: resource.readOnly ? undefined : () => resource.include(cards.filter(card => card.record.selected).map(card => ({ id: card.record.id, selected: false })), true),
    onRestore: resource.readOnly ? undefined : resource.restore,
  };
}

export function reviewStatus(state: OcrEditor["state"] | undefined, reload: OcrEditor["reload"]) {
  if (state === "loading") return "Refreshing";
  return state === "failed" && reload ? "Refresh failed" : undefined;
}

export function reviewMessage(feedback: string | undefined, failed: boolean) {
  const text = feedback?.replace(/\.$/u, "");
  if (!failed) return text;
  if (!text || text === "Pending") return "Could not refresh review";
  return `${text === "Not confirmed yet" ? "Save unclear" : text} · Could not refresh review`;
}
