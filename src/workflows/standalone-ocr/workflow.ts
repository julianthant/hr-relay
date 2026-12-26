import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../models/processing/workbooks/reference-choice.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrInput } from "../../models/workflows/standalone-ocr/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../models/workflows/ocr/roster.js";
import { PositiveIntSchema } from "../../rules/identity/ids.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { standaloneOcrReadDocument } from "./steps/read-document/step.js";

export const standaloneOcrWorkflow = defineWorkflow({
  id: "standalone-ocr", version: 1, code: "or", label: "Standalone OCR", icon: "FileScan", category: "documents",
  summary: "Read and correct records from an Oath, Emergency Contact or I-9 PDF, with original pages and no downstream release.",
  input: StandaloneOcrInput, canonicalInput: StandaloneOcrCanonicalInput, inputSubject: "document",
  requiredWorkbookFields: [...OCR_ROSTER_FIELDS],
  workbookReference: { id: OCR_ROSTER_TYPE_ID, keyFieldId: "eid", mode: "all", writableFields: [] },
  requiresOcrProvider: () => true,
  surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: { uploadRun: {
    title: { segments: [{ kind: "literal", text: "Standalone OCR PDFs" }] },
    fields: [{ kind: "select", field: "formType", label: "Form", required: true, options: [
      { value: "oath", label: "Oath" }, { value: "emergency-contact", label: "Emergency Contact" }, { value: "i9", label: "I-9" },
    ] }, { kind: "select", field: "rosterMode", label: "Roster", required: true, options: [
      { value: "saved", label: "Saved roster" }, { value: "none", label: "No roster" },
    ] }],
    pdfInput: { documentField: "document", fileNameField: "fileName", readingIdField: "readingId",
      fixed: { rosterMode: "saved", reading: { kind: "subscription" } } },
    accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: PositiveIntSchema.parse(25 * 1024 * 1024) }],
    successMessage: { segments: [{ kind: "literal", text: "PDFs attached for standalone review." }] },
  } },
  role: defineWorkflowRole({ kind: "composition" }), details: [],
  scenarios: [
    "standalone-ocr/no-roster-review",
    "standalone-ocr/saved-roster-match",
    "standalone-ocr/roster-admission",
    "standalone-ocr/blank-document",
    "standalone-ocr/page-recovery",
    "standalone-ocr/cancel",
  ],
  identity: { matchKey: input => `${input.document.sha256}:${input.formType}:${input.readingId}` },
  presentation: { hideSubject: true, title: input => input.fileName, subtitle: () => "OCR document review" },
  nodePurposes: [
    { nodeId: WORKSHEET_ROW_CHOICE_GATE, purpose: "Wait for the operator to choose one roster row for each employee with conflicting rows." },
    { nodeId: "read-roster-choice", purpose: "Pass any recorded roster row choices to the PDF reading step." },
    { nodeId: "read-document", purpose: "Read the PDF through the private OCR reader, using the resolved roster when available." },
    { nodeId: "read-review", purpose: "Confirm that the reader returned a review-only result and count the records available for correction." },
  ],
  steps: standaloneOcrReadDocument.build,
});
