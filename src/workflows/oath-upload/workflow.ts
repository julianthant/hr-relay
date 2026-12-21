import { inquiryDefinition } from "./steps/inquiry/step.js";
import { OathUploadInputSchema, OathUploadCanonicalInput } from "../../models/workflows/oath-upload/input.js";
import { OCR_ROSTER_TYPE_ID, OCR_ROSTER_FIELDS } from "../../models/workflows/ocr/roster.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../models/workflow/presentation.js";
import { defineWorkflowRole } from "../../workflow-kit/validation/module-role.js";
import { PositiveIntSchema } from "../../rules/identity/ids.js";
import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";
import { inquiryScenarios } from "../../models/systems/servicenow/inquiry.js";
import { EMPLOYEE_REFERENCE_CHECK } from "../../models/processing/workbooks/reference-fields.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../models/processing/workbooks/reference-choice.js";
import { usesOcrProvider } from "../../models/workflows/ocr/input.js";

export const oathUploadWorkflow = defineWorkflow({
  id: "oath-upload", version: 1, code: "ou", label: "Oath Upload", icon: "FileText", category: "documents",
  summary: "Dry run only. Review an oath PDF and preview signer changes. Live runs require saved ServiceNow attachment verification.",
  requiredWorkbookFields: [...OCR_ROSTER_FIELDS], workbookReference: { id: OCR_ROSTER_TYPE_ID, keyFieldId: "eid", mode: "all", writableFields: [] },
  workbookCheck: EMPLOYEE_REFERENCE_CHECK, input: OathUploadInputSchema, canonicalInput: OathUploadCanonicalInput,
  inputSubject: "document", surface: { shape: "operation" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS,
  requiresOcrProvider: usesOcrProvider,
  capabilities: { review: false, editData: false, singleAcquisitionPerSystemPerClaim: true, requiresInquiryReceipt: "always" },
  surfaces: { uploadRun: { title: { segments: [{ kind: "literal", text: "Oath Upload PDFs" }] },
    fields: [],
    pdfInput: { documentField: "document", fileNameField: "fileName", readingIdField: "readingId", fixed: { roster: null, reading: { kind: "subscription" } } },
    accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: PositiveIntSchema.parse(25 * 1024 * 1024) }],
    successMessage: { segments: [{ kind: "literal", text: "PDFs attached for Oath Upload runs." }] } } }, details: [], role: defineWorkflowRole({ kind: "composition" }),
  identity: { matchKey: input => input.document.sha256 },
  presentation: { title: input => input.fileName, subtitle: () => "Approved PDF records" },
  scenarios: inquiryScenarios,
  nodePurposes: [
    { nodeId: WORKSHEET_ROW_CHOICE_GATE, purpose: "Resolve conflicting roster rows." },
    { nodeId: "read-roster-choice", purpose: "Bind the selected roster before review." },
    { nodeId: "read-document", purpose: "Review the original PDF and release its oath records." },
    { nodeId: "approved-records", purpose: "Authenticate the released snapshot." },
    { nodeId: "members", purpose: "Start one Oath Signature run per approved record." },
    { nodeId: "read-signers", purpose: "Stop unless every signer has a matching result." },
    { nodeId: "read-attachment", purpose: "Check the original PDF identity and digest." },
    { nodeId: "submit-inquiry", purpose: "Require a ticket receipt with the verified attachment." },
  ],
  steps: inquiryDefinition.build,
});
