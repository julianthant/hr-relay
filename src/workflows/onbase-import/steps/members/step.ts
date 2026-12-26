import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import { ReadApprovedOcrSnapshot } from "../../../../models/processing/ocr/read-approved-snapshot.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import { approvedOnbasePage, onbaseApprovalRefusal } from "../../../../models/workflows/onbase-import/approved-page.js";
import type { OnbaseImportInputSchema } from "../../../../models/workflows/onbase-import/input.js";
import { ONBASE_FILING_WORKFLOW_ID, OnbaseWorkflowInputSchema } from "../../../../models/workflows/onbase/input.js";
import { ReadOnbaseImportResult } from "../../../../models/workflows/onbase-import/read-result.js";
import { OnbaseResultSchema } from "../../../../models/workflows/onbase/result.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { buildApprovedOcrRecords } from "../../../../workflow-kit/approved-ocr-records.js";

const READ_DOCUMENT = { key: "read-document", label: "Read and approve PDF", system: "local",
  review: { pages: [{ id: "approved-pdf", title: "Emergency Contact PDF", mode: "Read only",
    nodeIds: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "read-document", "approved-records"],
    lines: [
      { id: "read-and-approve", kind: "read", text: "Read the uploaded PDF and wait for you to review and approve its records in Logs.", nodeIds: ["read-document"] },
      { id: "approved-selection", kind: "check", text: "Use the current approved records and their original PDF pages.", nodeIds: ["approved-records"] },
    ], fields: [{ id: "pdf", label: "PDF", inputField: "fileName", example: "Fictional emergency-contact.pdf",
      source: { origin: "PDF upload", detail: "The PDF attached when this run starts.", chain: [] } }],
  }], branchLabels: [], starts: [{ nodeId: "read-document", each: "This PDF" }] },
} as const;
const MEMBERS = { key: "members", label: "File approved pages in OnBase", system: "onbase",
  review: { pages: [{ id: "approved-pages", title: "Approved pages", mode: "Read only", nodeIds: ["members", "read-result"],
    lines: [
      { id: "start-members", kind: "action", text: "Start a separate OnBase filing for each approved, unambiguous original PDF page.", nodeIds: ["members"] },
      { id: "account-for-members", kind: "check", text: "Check that every approved page has one settled filing outcome and retain those outcomes.", nodeIds: ["read-result"] },
    ], fields: [],
  }], branchLabels: [], starts: [{ nodeId: "members", each: "Each approved page" }],
    outcomes: [{ nodeId: "members", value: "child-failed", then: "Retains each failed filing in Logs alongside completed filings." }],
  },
} as const;

function buildImportPages(author: WorkflowAuthor<typeof OnbaseImportInputSchema>) {
  const graph = buildApprovedOcrRecords(author, {
    ocrInput: (input, choice) => ({ ...input, formType: "emergency-contact", roster: chooseOcrRoster(input, choice), rosterChoice: "not-required" }),
    target: { id: WorkflowIdSchema.parse(ONBASE_FILING_WORKFLOW_ID), input: OnbaseWorkflowInputSchema, result: OnbaseResultSchema },
    memberSystem: MEMBERS.system,
    memberLabel: MEMBERS.label,
    filter: () => true,
    validate: records => {
      if (onbaseApprovalRefusal(records)) throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    },
    memberInput: ({ document, readingId }, { record }, { review }, selection) => {
      const page = approvedOnbasePage(document, record, review, selection);
      if (page === undefined || review.accounting.readingId !== readingId) throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
      return page;
    },
  });
  const settled = author.task({ id: "read-result", label: "Account for approved OnBase pages",
    contract: ReadOnbaseImportResult, replay: "always-rerun" }, [graph.ocr, graph.approved, graph.members], ({ outputs }) => {
    const ocr = outputs["read-document"];
    if (ocr.state !== "done" || ocr.output.approvedSnapshot === null) {
      throw new TaskError(ReadOnbaseImportResult.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    }
    return { approval: ocr.output.approvedSnapshot, approvedCount: outputs["approved-records"].snapshot.records.length, members: [...outputs.members] };
  });
  return {
    steps: [[READ_DOCUMENT, graph.steps[0][1]], [MEMBERS, [graph.members, settled]]] as const,
    result: author.result(ReadOnbaseImportResult.output, [settled], ({ outputs }) => outputs["read-result"]),
  };
}

export const onbaseImportPagesDefinition = defineStep({
  group: MEMBERS,
  build: buildImportPages,
  proof: { id: "onbase-import-members", order: 92,
    build: (parent: WorkflowDefinition<typeof OnbaseImportInputSchema>) => ({
      ...inheritStepProof(parent), code: "oim", label: "OnBase approved pages",
      summary: "Proves that only the exact approved PDF pages reach the OnBase filing child.",
      steps: buildImportPages,
    }),
  },
});
