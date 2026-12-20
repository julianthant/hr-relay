import { z } from "zod";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { ReadApprovedOcrSnapshot } from "../../../../models/processing/ocr/read-approved-snapshot.js";
import { childRunOutcomeSchema } from "../../../../models/workflow/graph.js";
import { approvedOnbasePage } from "../../../../models/workflows/onbase-import/approved-page.js";
import type { OnbaseImportInputSchema } from "../../../../models/workflows/onbase-import/input.js";
import { OnbaseWorkflowInputSchema } from "../../../../models/workflows/onbase/input.js";
import { OcrApprovalReferenceSchema } from "../../../../models/workflows/ocr/result.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { OnbaseResultSchema } from "../../../onbase/steps/import-document/step.js";
import { buildApprovedOcrRecords } from "../../../ocr/steps/source-pages/step.js";

const resultSchema = z.strictObject({
  approval: OcrApprovalReferenceSchema,
  members: z.array(childRunOutcomeSchema(OnbaseResultSchema)),
});

const MEMBERS = { key: "members", label: "File approved pages in OnBase", system: "onbase" } as const;

function buildImportPages(author: WorkflowAuthor<typeof OnbaseImportInputSchema>) {
  const graph = buildApprovedOcrRecords(author, {
    ocrInput: input => ({ ...input, formType: "emergency-contact", roster: null, rosterChoice: "not-required" }),
    target: { id: WorkflowIdSchema.parse("onbase"), input: OnbaseWorkflowInputSchema, result: OnbaseResultSchema },
    memberSystem: MEMBERS.system,
    memberLabel: MEMBERS.label,
    filter: () => true,
    validate: () => {},
    memberInput: ({ document }, { record }, { review }, selection) => {
      const page = approvedOnbasePage(document, record, review, selection);
      if (page === undefined) throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
      return page;
    },
  });
  return { steps: graph.steps, result: author.result(resultSchema, [graph.ocr, graph.members], ({ outputs }) => {
    const ocr = outputs["read-document"];
    if (ocr.state !== "done" || ocr.output.approvedSnapshot === null) {
      throw new TaskError(ReadApprovedOcrSnapshot.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    }
    return { approval: ocr.output.approvedSnapshot, members: [...outputs.members] };
  }) };
}

export const onbaseImportPagesDefinition = defineStep({
  group: MEMBERS,
  build: buildImportPages,
  proof: { id: "onbase-import-members", order: 43,
    build: (parent: WorkflowDefinition<typeof OnbaseImportInputSchema>) => ({
      ...inheritStepProof(parent), code: "oim", label: "OnBase approved pages",
      summary: "Proves that only the exact approved PDF pages reach the OnBase filing child.",
      steps: buildImportPages,
    }),
  },
});
