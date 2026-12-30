import { ocrEmployeeIdAnswer } from "../../ocr/review.js";
import { ocrRecordSourcePages, type OcrReviewRecord } from "../../ocr/review-record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { OnbaseWorkflowInputSchema } from "../onbase/input.js";
import { subjectName } from "../ocr/review-records.js";
import type { OcrReviewCheckpoint } from "../ocr/review-seed.js";
import type { OnbaseImportInput } from "./input.js";

type PageReview = Pick<OcrReviewCheckpoint, "formType"> & {
  readonly records: readonly { recordId: string; sourcePage: number }[];
  readonly accounting: Pick<OcrReviewCheckpoint["accounting"], "manifest">;
};

function isSelected(record: OcrReviewRecord, selection: readonly OcrReviewRecord[]) {
  const selected = selection.find(candidate => candidate.recordId === record.recordId);
  return selected !== undefined && (selected === record || canonicalJsonStringify(selected) === canonicalJsonStringify(record));
}

function eligible(record: OcrReviewRecord) {
  const employee = ocrEmployeeIdAnswer(record.fields);
  return !record.discarded && record.fields.blockingPaths.length === 0 && record.assertedEid !== null
    && (employee?.state !== "read" || employee.value === record.assertedEid) && subjectName(record.fields, "emergency-contact") !== null;
}

export function onbaseApprovalRefusal(records: readonly OcrReviewRecord[]) {
  return records.length > 0 && records.every(eligible) ? undefined : "OCR_REVIEW_REFUSED" as const;
}

function sharedPage(review: PageReview, selection: readonly OcrReviewRecord[], recordId: string, sourcePage: number) {
  const original = new Set(review.records.filter(source => source.sourcePage === sourcePage).map(source => source.recordId));
  return selection.some(other => other.recordId !== recordId && (other.provenance === undefined
    ? original.has(other.recordId) : other.provenance.pages.some(page => page.sourcePage === sourcePage)));
}

export function approvedOnbasePage(document: OnbaseImportInput["document"], record: OcrReviewRecord, review: PageReview,
  selection: readonly OcrReviewRecord[]) {
  if (review.formType !== "emergency-contact" || canonicalJsonStringify(document) !== canonicalJsonStringify(review.accounting.manifest.document)
    || !eligible(record) || !isSelected(record, selection)) return undefined;
  const [sourcePage, extra] = ocrRecordSourcePages(review.records, record);
  if (sourcePage === undefined || extra !== undefined || sourcePage > review.accounting.manifest.pageCount
    || record.provenance?.pages.some(page => page.pageKind !== "emergency-contact") === true
    || sharedPage(review, selection, record.recordId, sourcePage)) return undefined;
  const referenceName = subjectName(record.fields, "emergency-contact");
  if (referenceName === null) return undefined;
  return OnbaseWorkflowInputSchema.parse({ document, sourcePage, ucpathId: record.assertedEid, referenceName });
}
