import { ocrRecordSourcePages, type OcrReviewRecord } from "../../ocr/review-record.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { OnbaseWorkflowInputSchema } from "../onbase/input.js";
import { subjectName } from "../ocr/review-records.js";
import type { OcrReviewCheckpoint } from "../ocr/review-seed.js";
import type { RunRecord } from "../../run/record.js";
import { ONBASE_IMPORT_WORKFLOW_ID, OnbaseImportInputSchema, type OnbaseImportInput } from "./input.js";

type PageReview = Pick<OcrReviewCheckpoint, "formType"> & {
  readonly records: readonly { recordId: string; sourcePage: number }[];
  readonly accounting: Pick<OcrReviewCheckpoint["accounting"], "manifest">;
};

export function approvedOnbasePage(document: OnbaseImportInput["document"], record: OcrReviewRecord, review: PageReview,
  selection: readonly OcrReviewRecord[]) {
  if (review.formType !== "emergency-contact" || canonicalJsonStringify(document) !== canonicalJsonStringify(review.accounting.manifest.document)
    || record.discarded || record.assertedEid === null || record.fields.blockingPaths.length !== 0) return undefined;
  const [sourcePage, extra] = ocrRecordSourcePages(review.records, record);
  if (sourcePage === undefined || extra !== undefined || sourcePage > review.accounting.manifest.pageCount
    || record.provenance?.pages.some(page => page.pageKind !== "emergency-contact") === true
    || selection.some(other => other.recordId !== record.recordId && ocrRecordSourcePages(review.records, other).includes(sourcePage))) return undefined;
  const referenceName = subjectName(record.fields, "emergency-contact");
  if (referenceName === null) return undefined;
  return OnbaseWorkflowInputSchema.parse({ document, sourcePage, ucpathId: record.assertedEid, referenceName });
}

export function standaloneFilingDocument(parent: RunRecord): OnbaseImportInput["document"] | undefined {
  if (parent.envelope.workflow !== ONBASE_IMPORT_WORKFLOW_ID && parent.envelope.workflow !== "onbase-import-members") return undefined;
  return OnbaseImportInputSchema.parse(parent.input.parsed.value).document;
}
