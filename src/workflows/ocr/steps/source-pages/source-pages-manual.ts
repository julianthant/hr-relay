import { z } from "zod";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { JsonValueSchema } from "../../../../rules/validation/canonical-json.js";
import { PDF_PAGE_LIMIT } from "../../../../models/processing/extraction/extract-pdf-pages.js";
import { admitManualOcrPageValues, parseManualOcrDocumentValues } from "../../../../models/workflows/ocr-page/input.js";
import { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";

const DOCUMENT_VALUES = { off: "values", allowsChildFanOut: true } as const;
export const SOURCE_COUNT: StepManualDeclaration = {
  ...DOCUMENT_VALUES,
  form: { fields: [{ key: "pageCount", label: "Original page count", kind: "integer", min: 1,
    help: "Relay renders the PDF to verify the count and bind the original pages." }] },
  produces: {}, keeps: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "render-pages", "read-source-pages"],
  refine: ({ pageCount }) => typeof pageCount === "number" && pageCount <= PDF_PAGE_LIMIT ? []
    : [{ field: "pageCount", message: `Enter a page count from 1 through ${PDF_PAGE_LIMIT}.` }],
  bindInput: (input, { pageCount }) => JsonValueSchema.parse(OcrInputSchema.parse({ ...OcrInputSchema.parse(input), assertedPageCount: pageCount })),
};
export const MANUAL_PAGE_READINGS: StepManualDeclaration = {
  ...DOCUMENT_VALUES,
  form: { fields: [{ key: "readings", label: "Original page readings", kind: "text-list", format: "ocr-document-readings", withheld: true,
    help: "Enter one JSON reading per line with sourcePage, pageKind, readAt (ISO time) and record. Use an answers list of path and answer pairs, or null for a non-form page." }] },
  produces: {}, keeps: ["read-pages"],
  refine: ({ readings }, submission) => {
    if (submission === undefined) return [];
    const { formType, document } = OcrInputSchema.parse(submission);
    try {
      for (const { sourcePage, values } of parseManualOcrDocumentValues(z.array(z.string()).parse(readings))) {
        admitManualOcrPageValues({ formType, sourcePage, sourceSha256: document.sha256, actorId: "local-operator", values });
      }
      return [];
    } catch {
      return [{ field: "readings", message: "Enter a valid reading for the selected form on each original page." }];
    }
  },
  bindInput: (input, { readings }) => JsonValueSchema.parse(OcrInputSchema.parse({ ...OcrInputSchema.parse(input), extractWithOcr: true,
    reading: { kind: "manual", actorId: "local-operator", assertions: parseManualOcrDocumentValues(z.array(z.string()).parse(readings)) } })),
  withholdsBoundInput: input => OcrInputSchema.safeParse(input).data?.reading.kind === "manual",
};
export const WITHHOLD_RELEASE: StepManualDeclaration = {
  ...DOCUMENT_VALUES,
  form: { fields: [{ key: "release", label: "Record release", kind: "enum", values: ["withhold"] }] },
  produces: {}, skips: ["approve-records"], skipsGatesAndTransactions: true,
};
function leaveUnread(label: string, skips: readonly string[]): StepManualDeclaration {
  return { ...DOCUMENT_VALUES, form: { fields: [{ key: "outcome", label, kind: "enum", values: ["leave unverified"] }] },
    produces: {}, skips };
}
export const UNGROUPED_RECORDS = leaveUnread("Record grouping", ["build-review"]);
export const UNVERIFIED_IDENTITIES = leaveUnread("Identity verification", ["lookup-identities"]);
export const UNVERIFIED_SIGNERS = leaveUnread("Signer verification", ["lookup-signers", "read-result"]);
