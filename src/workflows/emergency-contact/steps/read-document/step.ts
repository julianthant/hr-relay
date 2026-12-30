import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { ocrRecordSourcePages } from "../../../../models/ocr/review-record.js";
import type { OcrApprovedSnapshot } from "../../../../models/ocr/review.js";
import { CONTACT_MEMBER_WORKFLOW_ID, EmergencyContactMemberInputSchema } from "../../../../models/workflows/emergency-contact-member/input.js";
import { EmergencyContactInputSchema, emergencyContactOcrInput } from "../../../../models/workflows/emergency-contact/input.js";
import { ReadEmergencyContactResult } from "../../../../models/workflows/emergency-contact/read-result.js";
import { EmergencyContactMemberResultSchema } from "../../../../models/workflows/emergency-contact/result.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { approvedEmergencyContact } from "../../../../rules/ucpath/emergency-contact.js";
import { emergencyContactSelectionIssues } from "../../../../rules/ucpath/emergency-contact-selection.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { approvedRecordHasEid,buildApprovedOcrRecords } from "../../../../workflow-kit/approved-ocr-records.js";

import { ReadApprovedOcrSnapshot } from "../../../../models/processing/ocr/read-approved-snapshot.js";
import { defineStep,inheritStepProof,type WorkflowAuthor,type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
export const READ_DOCUMENT_STEP = Object.freeze({ key: "read-document", label: "Read and approve PDF", system: "local" as const,
  review: { pages: [{ id: "approved-pdf", title: "Emergency Contact PDF", mode: "Read only", nodeIds: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "read-document", "approved-records"],
    lines: [
      { id: "read-and-approve", kind: "read", text: "Read the uploaded PDF and wait for you to review and approve its records in Logs.", nodeIds: ["read-document"] },
      { id: "approved-selection", kind: "check", text: "Use only the current approved records and their original PDF pages.", nodeIds: ["approved-records"] },
    ], fields: [{ id: "pdf", label: "PDF", inputField: "fileName", example: "Fictional emergency-contact.pdf",
      source: { origin: "PDF upload", detail: "The PDF attached when this run starts.", chain: [] } }],
  }], branchLabels: [], starts: [{ nodeId: "read-document", each: "This PDF" }] } as const,
});
export function emergencyContactApprovalRefusal(records: readonly OcrApprovedSnapshot["records"][number][]) {
  return emergencyContactSelectionIssues(records)[0]?.code;
}
export function buildEmergencyContactRecords(author: WorkflowAuthor<typeof EmergencyContactInputSchema>) {
  const graph = buildApprovedOcrRecords(author, { ocrInput: (input, choice) => ({
      ...emergencyContactOcrInput(input), roster: chooseOcrRoster(input, choice) }),
      target: { id: WorkflowIdSchema.parse(CONTACT_MEMBER_WORKFLOW_ID), input: EmergencyContactMemberInputSchema, result: EmergencyContactMemberResultSchema },
      memberSystem: "ucpath", memberLabel: "Save approved emergency contacts in UCPath", filter: approvedRecordHasEid,
      validate: records => {
        const refusal = emergencyContactApprovalRefusal(records);
        if (refusal !== undefined) throw new TaskError(ReadEmergencyContactResult.id, refusal, ERROR_CATALOG[refusal].text);
      },
      memberInput: (input, approved, ocr, records) => {
        const filing = (record: typeof approved.record) => ({ emplId: approvedEmergencyContact(record).emplId, page: ocrRecordSourcePages(ocr.review.records, record)[0] });
        const own = filing(approved.record), index = records.findIndex(record => record.recordId === approved.record.recordId);
        const filed = records.slice(0, index).some(record => { const other = filing(record); return other.emplId === own.emplId && other.page === own.page; });
        return { ...approved, document: input.document, sourcePage: filed ? null : own.page, onbaseFiling: input.onbaseFiling };
      } });
  return { ...graph, steps: [[READ_DOCUMENT_STEP, graph.steps[0][1]]] as const,
    result: author.result(ReadApprovedOcrSnapshot.output, [graph.approved], ({ outputs }) => outputs["approved-records"]) };
}
export const emergencyContactReadDocumentDefinition = defineStep({ group: READ_DOCUMENT_STEP, build: buildEmergencyContactRecords,
  proof: { id: "emergency-contact-read-document", order: 30,
    build: (parent: WorkflowDefinition<typeof EmergencyContactInputSchema>) => ({ ...inheritStepProof(parent), code: "ecr",
      label: "Emergency Contact approved PDF", summary: "Awaits OCR release and reads its authenticated immutable snapshot without contact members.",
      steps: (author: WorkflowAuthor<typeof EmergencyContactInputSchema>) => buildEmergencyContactRecords(author),
    }),
  },
});
