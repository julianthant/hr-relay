import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";
import { OcrReviewedResultSchema, OcrWorkflowResultSchema } from "../../../../models/workflows/ocr/result.js";
import { standaloneOcrChild, type StandaloneOcrInput } from "../../../../models/workflows/standalone-ocr/input.js";
import { ReadStandaloneOcrReview } from "../../../../models/workflows/standalone-ocr/read-review.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import { TaskError } from "../../../../workflow-kit/errors.js";
import { buildRosterChoice } from "../../../../workflow-kit/approved-ocr-records.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";

const step = {
  key: "read-document", label: "Read PDF for review", system: "local",
  review: {
    starts: [{ nodeId: "read-document", each: "This PDF" }],
    pages: [{ id: "source-pdf", title: "Original PDF", mode: "Read only", nodeIds: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "read-document", "read-review"],
      lines: [{ id: "read", kind: "read", text: "Read each original page and retain the records for correction.", nodeIds: ["read-document"] }],
      fields: [{ id: "file", label: "PDF", inputField: "fileName", example: "sample.pdf",
        source: { origin: "PDF upload", detail: "The original PDF attached at start.", chain: [] } }],
    }], branchLabels: [],
  },
} as const;

function build(author: WorkflowAuthor<typeof StandaloneOcrInput>) {
  const { choice, bound } = buildRosterChoice<typeof StandaloneOcrInput>(author);
  const document = author.delegate({ id: "read-document", label: "Read PDF for review",
    target: { id: WorkflowIdSchema.parse("ocr"), input: OcrInputSchema, result: OcrWorkflowResultSchema },
    edgeId: "document-ocr", cardinality: "one", await: "terminal", join: "one",
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "hidden-unless-failed" },
  }, [bound], { bind: ({ input, outputs }) => ({
    ...standaloneOcrChild(input), roster: chooseOcrRoster(input, outputs["read-roster-choice"].choice ?? undefined),
  }), deriveChildItemId: (_input, identity) => identity.canonicalItemId });
  const review = author.task({ id: "read-review", contract: ReadStandaloneOcrReview, replay: "always-rerun" }, [document], ({ outputs }) => {
    const child = outputs["read-document"];
    const reviewed = child.state === "done" ? OcrReviewedResultSchema.safeParse(child.output).data : undefined;
    if (reviewed === undefined || reviewed.approvedSnapshot !== null)
      throw new TaskError(ReadStandaloneOcrReview.id, "OCR_REVIEW_REFUSED", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
    return { recordCount: reviewed.review.records.length };
  });
  return { steps: [[step, [choice, bound, document, review]]] as const,
    result: author.result(ReadStandaloneOcrReview.output, [review], ({ outputs }) => outputs["read-review"]) };
}

export const standaloneOcrReadDocument = defineStep({ group: step, build,
  proof: { id: "standalone-ocr-read-document", order: 44,
    build: (parent: WorkflowDefinition<typeof StandaloneOcrInput>) => ({
      ...inheritStepProof(parent), code: "ord", label: "Standalone OCR review",
      summary: "Reads a PDF through the private OCR reader with review-only authority.", steps: build,
    }),
  },
});
