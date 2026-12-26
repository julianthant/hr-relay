import { onbaseApprovalRefusal } from "../../models/workflows/onbase-import/approved-page.js";
import { OCR_ROSTER_TYPE_ID, OCR_ROSTER_FIELDS } from "../../models/workflows/ocr/roster.js";
import { EMPLOYEE_REFERENCE_CHECK } from "../../models/processing/workbooks/reference-fields.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../models/processing/workbooks/reference-choice.js";

import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { ONBASE_IMPORT_WORKFLOW_ID, OnbaseImportCanonicalInput, OnbaseImportInputSchema } from "../../models/workflows/onbase-import/input.js";
import { usesOcrProvider } from "../../models/workflows/ocr/input.js";
import { PositiveIntSchema } from "../../rules/identity/ids.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { onbaseImportPagesDefinition } from "./steps/members/step.js";

const UNNAMED_PDF_TITLE = "Emergency Contact PDF";

export const onbaseImportWorkflow = defineWorkflow({
  id: ONBASE_IMPORT_WORKFLOW_ID, version: 1, code: "oi", label: "OnBase Import", icon: "Upload", category: "documents",
  summary: "Reviews Emergency Contact PDFs and files approved pages in OnBase.",
  requiredWorkbookFields: [...OCR_ROSTER_FIELDS], workbookReference: { id: OCR_ROSTER_TYPE_ID, keyFieldId: "eid", mode: "all", writableFields: [] },
  approvedOcrRecordsRefusal: onbaseApprovalRefusal, workbookCheck: EMPLOYEE_REFERENCE_CHECK,
  input: OnbaseImportInputSchema, canonicalInput: OnbaseImportCanonicalInput, inputSubject: "document",
  surface: { shape: "operation" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  requiresOcrProvider: usesOcrProvider,
  role: defineWorkflowRole({ kind: "composition" }),
  surfaces: {
    uploadRun: {
      title: { segments: [{ kind: "literal", text: "OnBase Import PDFs" }] },
      fields: [{ kind: "boolean", field: "extractWithOcr", label: "Extract with OCR", initial: true }],
      pdfInput: { documentField: "document", fileNameField: "fileName", readingIdField: "readingId", fixed: { roster: null, reading: { kind: "subscription" } } },
      accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: PositiveIntSchema.parse(25 * 1024 * 1024) }],
      successMessage: { segments: [{ kind: "literal", text: "PDFs attached for OnBase Import" }] },
    },
  },
  identity: { matchKey: input => input.document.sha256 },
  presentation: { title: input => input.fileName ?? UNNAMED_PDF_TITLE, subtitle: () => "OnBase Import" },
  scenarios: [
    "onbase-import/approved-pages", "onbase-import/restart", "onbase-import/dry-run",
    "onbase-import/unknown", "onbase-import/partial-failure", "onbase-import/ambiguous-page",
  ],
  details: [],
  nodePurposes: [
    { nodeId: WORKSHEET_ROW_CHOICE_GATE, purpose: "Resolve roster choices when the OCR reader requires them." },
    { nodeId: "read-roster-choice", purpose: "Bind the roster choice before starting OCR." },
    { nodeId: "read-document", purpose: "Wait for OCR review and the operator's release of selected records." },
    { nodeId: "approved-records", purpose: "Authenticate the current exact approval and its selected records." },
    { nodeId: "members", purpose: "File each unambiguous approved page." },
    { nodeId: "read-result", purpose: "Account for each approved page using its settled filing outcome." },
  ],
  steps: onbaseImportPagesDefinition.build,
});
