import { deepFreeze } from "../../rules/validation/immutability.js";
import { WORKSHEET_ROW_CHOICE_GATE } from "../processing/workbooks/reference-choice.js";

export const gateDecisionEntries = deepFreeze([
  ...["work-study", "work-study-transaction"].map(workflowId => ({
    workflowId, gateId: "review-work-study-date", decisionPath: "decision", resolution: { source: "operator" },
    arms: [{ value: "continue", outcome: "approved", label: "Use verified hire date", summary: "The operator chose the hire date for a dry run." }],
  })),
  ...["i9-check-start", "i9-check-start-roster-reference", "i9-check-start-retention"].map(workflowId => ({
    workflowId, rowSelection: "i9-retention", rowSelectionFromVersion: 2, gateId: WORKSHEET_ROW_CHOICE_GATE, decisionPath: "decision", boundEvidencePath: "referenceDigest",
    resolution: { source: "workbook-reference", boundNodeId: "read-reference", boundOutputPath: "referenceDigest" },
    arms: [{ value: "selected", outcome: "taken", summary: "an operator selected retained worksheet rows for the retention review", label: "Use the selected rows" }],
  })),
  ...["ocr", "ocr-source-pages", "standalone-ocr", "standalone-ocr-read-document", "emergency-contact", "emergency-contact-read-document", "emergency-contact-members", "oath-upload", "oath-upload-inquiry",
    "onbase-import", "onbase-import-members"].map(workflowId => ({
    workflowId, rowSelection: "roster", gateId: WORKSHEET_ROW_CHOICE_GATE, decisionPath: "decision", boundEvidencePath: "referenceDigest",
    resolution: { source: "workbook-reference", boundInputPath: "roster.referenceDigest", inputCondition: { path: "rosterChoice", equals: "required" } },
    arms: [{ value: "selected", outcome: "taken", summary: "an operator selected retained worksheet rows for the employee roster", label: "Use the selected rows" }],
  })),
  ...["crm-doc-download", "crm-doc-download-reference", "crm-doc-download-package-worksheets"].map(workflowId => ({
    workflowId, rowSelection: "crm-documents", gateId: "document-row-choice", decisionPath: "decision", boundEvidencePath: "referenceDigest",
    resolution: { source: "workbook-reference", boundNodeId: "document-rows", boundOutputPath: "referenceDigest" },
    arms: [{ value: "selected", outcome: "taken", summary: "an operator selected retained worksheet rows for the CRM document batch",
      label: "Use the selected rows" }],
  })),
  ...["onboarding", "onboarding-crm-data", "onboarding-ucpath-search", "onboarding-i9-search", "onboarding-hire-writes", "onboarding-reference-check"].map(workflowId => ({
    workflowId, gateId: "roster-choice", decisionPath: "decision", boundEvidencePath: "row.binding.referenceDigest",
    resolution: { source: "workbook-reference", boundInputPath: "roster.binding.referenceDigest",
      inputCondition: { path: "roster.state", equals: "resolve-required" } },
    arms: [{ value: "selected", outcome: "taken", summary: "an operator selected this roster row for the hire review",
      label: "Use this roster row" }],
  })),
  ...["onboarding", "onboarding-hire-writes", "onboarding-reference-check"].map(workflowId => ({
    workflowId, gateId: "hire-review", decisionPath: "decision",
    resolution: { source: "operator", reviewedRows: { nodeId: "other-hires", rowsPath: "transactions", idPath: "transactionId", answerPath: "transactionIds" } },
    arms: [
      { value: "new-hire", outcome: "approved", summary: "an operator reviewed the complete transaction findings, ruled out every UCPath match and approved a new hire",
        label: "Approve new hire" },
      { value: "existing-person", outcome: "approved", summary: "an operator selected an existing EID that Person Org confirmed or that the operator picked from unconfirmed matches",
        label: "Use existing employee" },
    ],
  })),
  {
    workflowId: "separations-identity-check",
    gateId: "identity-approval",
    resolution: { source: "operator" },
    decisionPath: "decision",
    arms: [
      {
        value: "approved",
        outcome: "approved",
        label: "Approve match",
        summary: "an operator approved this name-resolved identity",
      },
      {
        value: "rejected",
        outcome: "rejected",
        label: "Reject match",
        hint: "Stops the run.",
        rejectReason: "Rejected in Logs",
        summary: "an operator REJECTED this name-resolved identity",
      },
    ],
    boundEvidencePath: "evidenceDigest",
  },
  {
    workflowId: "separations-ucpath-termination",
    gateId: "identity-approval",
    resolution: { source: "operator" },
    decisionPath: "decision",
    arms: [
      {
        value: "approved",
        outcome: "approved",
        label: "Approve match",
        summary: "an operator approved this identity before the UCPath termination was filed",
      },
      {
        value: "rejected",
        outcome: "rejected",
        label: "Reject match",
        hint: "Stops the run.",
        rejectReason: "Rejected in Logs",
        summary: "an operator REJECTED this identity, so no UCPath termination was filed",
      },
    ],
    boundEvidencePath: "evidenceDigest",
  },
  {
    workflowId: "separations-kuali-finalization",
    gateId: "identity-approval",
    resolution: { source: "operator" },
    decisionPath: "decision",
    arms: [
      {
        value: "approved",
        outcome: "approved",
        label: "Approve match",
        summary: "an operator approved this identity before the Kuali document was finalized",
      },
      {
        value: "rejected",
        outcome: "rejected",
        label: "Reject match",
        hint: "Stops the run.",
        rejectReason: "Rejected in Logs",
        summary: "an operator REJECTED this identity, so the Kuali document was not finalized",
      },
    ],
    boundEvidencePath: "evidenceDigest",
  },
  {
    workflowId: "separations",
    gateId: "identity-approval",
    resolution: { source: "operator" },
    decisionPath: "decision",
    arms: [
      {
        value: "approved",
        outcome: "approved",
        label: "Approve match",
        summary: "an operator approved this identity, and the write plan it consumes, before any "
          + "termination was filed",
      },
      {
        value: "rejected",
        outcome: "rejected",
        label: "Reject match",
        hint: "Stops the run.",
        rejectReason: "Rejected in Logs",
        summary: "an operator REJECTED this identity, so no termination was filed and the Kuali "
          + "document was left untouched",
      },
    ],
    boundEvidencePath: "evidenceDigest",
  },
]);
