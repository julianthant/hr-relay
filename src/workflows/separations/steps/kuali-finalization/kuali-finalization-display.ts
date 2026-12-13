import { KUALI_FINALIZATION_ASSERTIONS } from "../../../../models/ui/kuali-separation-finalization.js";
import type { WorkflowGroupOptions } from "../../../../workflow-kit/workflow-definition.js";

export const KUALI_FINALIZATION_DISPLAY = {
  description: "Confirm the termination is current in UCPath, then finalize the Kuali document.",
  system: "kuali",
  operatorFields: [
    { label: "UCPath transaction", example: "T000000001", sources: [{ nodeId: "filing-presence", kind: "output", fieldPath: "transactionId" }] },
    { label: "Approval status", example: "Submitted", sources: [{ nodeId: "filing-presence", kind: "output", fieldPath: "approvalStatus" }] },
  ],
  review: {
    pages: [
      {
        id: "ucpath-filing",
        title: "SS Smart HR transaction detail",
        mode: "Read only",
        nodeIds: ["filing-presence"],
        lines: [{ id: "verify-filing", kind: "check", text: "Confirm the exact termination filing is current in UCPath.", nodeIds: ["filing-presence"] }],
        fields: [
          {
            id: "ucpath-transaction",
            operatorField: "UCPath transaction",
            source: {
              origin: "UCPath",
              detail: "Exact current transaction found for the separation.",
              chain: [],
              read: { stepKey: "kuali-finalization", page: "SS Smart HR transaction detail", field: "UCPath transaction" }
            }
          },
          {
            id: "approval-status",
            operatorField: "Approval status",
            source: {
              origin: "UCPath",
              detail: "Current approval status of the filing.",
              chain: [],
              read: { stepKey: "kuali-finalization", page: "SS Smart HR transaction detail", field: "Approval status" }
            }
          }
        ]
      },
      {
        id: "kuali-document",
        title: "Kuali RRSS Separation Request Form",
        mode: "Fill form",
        nodeIds: ["finalize-kuali"],
        when: [{ "finalize-kuali": ["saved", "dry-run"] }],
        lines: [
          { id: "fill-finalization", kind: "action", text: "Fill the reviewed transaction, dates, department and timekeeper details.", nodeIds: ["finalize-kuali"] },
          { id: "verify-staged", kind: "check", text: "Verify the exact document and staged finalization values.", nodeIds: ["finalize-kuali"] },
          { id: "save-document", kind: "click", target: "Save", nodeIds: ["finalize-kuali"], when: [{ "dry-run": ["false"], "finalize-kuali": ["saved"] }] }
        ],
        fields: [
          {
            id: "kuali-document-department",
            example: "Campus Dining",
            label: "Department",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.department" }],
            source: {
              origin: "Matched department option",
              detail: "The Kuali option matched to the active UCPath department.",
              chain: [],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Kuali department option" }
            }
          },
          {
            id: "kuali-document-payroll-title-code",
            example: "000001",
            label: "Payroll title code",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.payrollTitleCode" }],
            source: { origin: "UCPath employment", detail: "The payroll title code read from the selected active job.", chain: [] }
          },
          {
            id: "kuali-document-payroll-title",
            example: "Fictional analyst",
            label: "Payroll title",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.payrollTitle" }],
            source: {
              origin: "UCPath employment",
              detail: "The payroll title read from the selected active job.",
              chain: [],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Payroll title" }
            }
          },
          {
            id: "kuali-document-timekeeper-name",
            example: "Synthetic Timekeeper",
            label: "Timekeeper name",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.timekeeperName" }],
            source: { origin: "Configured timekeeper", detail: "The timekeeper name supplied when the run starts.", chain: [] }
          },
          {
            id: "kuali-document-last-day-worked",
            example: "4/25/2031",
            label: "Last day worked",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.lastDayWorked" }],
            source: {
              origin: "Reconciled separation dates",
              detail: "Use the reconciled last day worked.",
              chain: [],
              read: { stepKey: "kronos-timecard", page: "Timecard", field: "Last day worked" }
            }
          },
          {
            id: "kuali-document-separation-date",
            example: "4/26/2031",
            label: "Separation date",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.separationDate" }],
            source: {
              origin: "Reconciled separation dates",
              detail: "Use the reconciled separation date.",
              chain: [],
              read: { stepKey: "kronos-timecard", page: "Timecard", field: "Separation date" }
            }
          },
          {
            id: "kuali-document-termination-effective-date",
            example: "4/27/2031",
            label: "Termination effective date",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.terminationEffectiveDate" }],
            source: {
              origin: "Reconciled separation dates and UCPath receipt",
              detail: "Use the reconciled effective date checked against the current UCPath filing.",
              chain: [],
              read: { stepKey: "ucpath-transaction", page: "SS Smart HR transaction detail", field: "Effective date" }
            }
          },
          {
            id: "kuali-document-transaction-number",
            example: "T000000001",
            label: "Transaction number",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.transactionNumber" }],
            source: {
              origin: "Verified UCPath receipt",
              detail: "Use the exact transaction whose current filing was independently verified.",
              chain: [],
              read: { stepKey: "ucpath-transaction", page: "SS Smart HR transaction detail", field: "Transaction number" }
            }
          },
          {
            id: "kuali-document-timekeeper-comments",
            example: "ST: UCPath transaction T000000001 filed for Kuali document 3000001.",
            label: "Timekeeper comments",
            transactionFields: [{ nodeId: "finalize-kuali", kind: "input", fieldPath: "variables.timekeeperComments" }],
            source: {
              origin: "Existing comments and filing details",
              detail: "Preserve existing Kuali comments, add any date-change explanation and append the verified filing line.",
              chain: [
                { label: "Existing Kuali comments", detail: "Read the existing text from the separation document and preserve it." },
                { label: "Filing details", detail: "Append the transaction number, document number, timekeeper initials and reference date." }
              ]
            }
          },
          {
            id: "kuali-document-request-acknowledged",
            label: "Request acknowledged",
            constant: { nodeIds: ["finalize-kuali"], value: KUALI_FINALIZATION_ASSERTIONS.requestAcknowledged },
            example: "Checked",
            source: { origin: "Workflow rule", detail: "Use the declared separation finalization choice.", chain: [] }
          },
          {
            id: "kuali-document-termination-template-submitted",
            label: "Termination template submitted",
            constant: { nodeIds: ["finalize-kuali"], value: KUALI_FINALIZATION_ASSERTIONS.submittedTerminationTemplate },
            example: "Checked",
            source: { origin: "Workflow rule", detail: "Use the declared separation finalization choice.", chain: [] }
          },
          {
            id: "kuali-document-final-pay",
            label: "Final pay",
            constant: { nodeIds: ["finalize-kuali"], value: KUALI_FINALIZATION_ASSERTIONS.finalPay },
            example: "Does not need final pay · student",
            source: { origin: "Workflow rule", detail: "Use the declared separation finalization choice.", chain: [] }
          }
        ]
      }
    ],
    branchLabels: []
  } as const,
} satisfies WorkflowGroupOptions;
