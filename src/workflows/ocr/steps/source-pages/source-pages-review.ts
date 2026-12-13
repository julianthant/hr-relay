import { WORKSHEET_ROW_CHOICE_GATE } from "../../../../models/processing/workbooks/reference-choice.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const OCR_SOURCE_PAGES_STEP = Object.freeze({ ...defineWorkflowStep({ key: "source-pages", label: "Prepare source pages" }), system: "local" as const,
  description: "Render every original PDF page and bind each page's form type and reading method to the source manifest.",
  review: {
    pages: [
      {
        id: "source-pdf",
        title: "Source PDF",
        mode: "Read only",
        nodeIds: [WORKSHEET_ROW_CHOICE_GATE, "read-roster-choice", "render-pages", "read-source-pages"],
        lines: [
          { id: "render", kind: "action", text: "Render every original PDF page.", nodeIds: ["render-pages"] },
          { id: "source", kind: "check", text: "Check each original page’s form type and reading method.", nodeIds: ["read-source-pages"] }
        ],
        fields: [
          { id: "pdf", label: "PDF", inputField: "fileName", example: "Fictional emergency-contact.pdf",
            source: { origin: "PDF upload", detail: "The original PDF supplied by the parent run.", chain: [] } },
          { id: "pages", label: "Pages", taskFields: [{ nodeId: "read-source-pages", kind: "output", fieldPath: "manifest.pageCount" }],
            source: { origin: "Original PDF", detail: "The number of original pages verified before any reading starts.", chain: [] } },
        ]
      }
    ],
    branchLabels: []
  } as const,
});
export const PAGE_READINGS_GROUP = { key: "page-readings", label: "Read document pages", system: "local",
  description: "Read each original page through the delegated OCR Page workflow and retain every completed or failed reading for review.",
  review: { pages: [], branchLabels: [], starts: [{ nodeId: "read-pages", each: "Each original page" }],
    outcomes: [{ nodeId: "read-pages", value: "child-failed", then: "Keeps each failed page in the document review. Correct or retry that page before approving its records; other page readings are retained." }],
  } as const,
} as const;
export const REVIEW_RECORDS_GROUP = { key: "review-records", label: "Group records for review", system: "local",
  description: "Account for every source page and group its readings into proposed records for operator review.",
  review: {
    pages: [
      {
        id: "ocr-records",
        title: "OCR records",
        mode: "Read only",
        nodeIds: ["build-review"],
        lines: [{ id: "group", kind: "check", text: "Account for every original page and group its readings into records for review.", nodeIds: ["build-review"] }],
        fields: [
          { id: "person", label: "Proposed person", example: "Example, Alex", taskFields: [{ nodeId: "build-review", kind: "output", fieldPath: "records.subjectName" }],
            source: { origin: "Original PDF reading", detail: "The name proposed by the page reading; identity still needs verification and your approval.", chain: [] } },
          { id: "page", label: "Original page", example: "1", taskFields: [{ nodeId: "build-review", kind: "output", fieldPath: "records.sourcePage" }],
            source: { origin: "Original PDF", detail: "The original page from which this proposed record was read.", chain: [] } },
        ]
      }
    ],
    branchLabels: []
  } as const,
} as const;
export const IDENTITY_LOOKUPS_GROUP = { key: "identity-lookups", label: "Look up proposed identities", system: "ucpath",
  description: "Check each proposed person through Person Lookup in UCPath and CRM, retaining the delegated outcomes for review.",
  review: { pages: [], branchLabels: [], starts: [{ nodeId: "lookup-identities", each: "Each proposed person" }] } as const,
} as const;
export const SIGNER_LOOKUPS_GROUP = { key: "signer-lookups", label: "Look up official signers", system: "i9",
  description: "Look up proposed official signers in I-9 Complete and retain all person and signer lookup outcomes with the source-bound review.",
  review: { pages: [], branchLabels: [], starts: [{ nodeId: "lookup-signers", each: "Each proposed official signer" }] } as const,
} as const;
export const APPROVAL_GROUP = { key: "approval", label: "Approve selected records", system: "local",
  description: "Require the operator's selection when approval is requested, preserving the bound source evidence before releasing records.",
  review: { pages: [], branchLabels: [],
    outcomes: [{ nodeId: "approve-records", value: "waits", then: "Waits for you to review, correct, select and approve the records in Logs when release is requested. Only the approved selection is released to the parent." }],
  } as const,
} as const;
