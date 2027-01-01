import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const HIRE_REVIEW_MANUAL: StepManualDeclaration = {
  off: "values",
  form: { fields: [
    { key: "decision", label: "Hire review decision", kind: "enum", values: ["New hire", "Existing person", "Undecided"] },
    { key: "emplId", label: "Reviewed employee ID", kind: "eid", optional: true, withheld: true, requiredWhen: { field: "decision", equals: "Existing person" } },
  ] },
  produces: {},
  skips: ["hire-findings", "other-hires", ONBOARDING_WRITE_REVIEW_GATE],
  skipsGatesAndTransactions: true,
};
export const HIRE_REVIEW_STEP = Object.freeze({ ...defineWorkflowStep({ key: "hire-review", label: "Review UCPath hire findings" }), system: "ucpath" as const,
  manual: HIRE_REVIEW_MANUAL,
  operatorFields: [
    { label: "Scan completeness", example: "Complete", sources: [{ nodeId: "hire-findings", kind: "output" as const, fieldPath: "state" }] },
    { label: "Observed at", example: "09/01/2026 11:00 AM", sources: [{ nodeId: "hire-findings", kind: "output" as const, fieldPath: "observedAt" }] },
    ...[["transactionId", "Transaction", "T009000001"], ["approvalStatus", "Approval status", "Pending"], ["displayedName", "UCPath name", "Bea Morrow"],
      ["emplId", "Employee ID", "10000001"], ["effectiveDate", "Effective date", "09/11/2026"], ["positionNumber", "Position", "12345678"], ["profileId", "Tracker Profile ID", "900001"]].map(([fieldPath, label, example]) => ({
      label, example, sources: [{ nodeId: "hire-findings", kind: "output" as const, fieldPath: `rows.${fieldPath}` }],
    })),
  ],
  review: {
    pages: [
      {
        id: "smart-hr-findings",
        title: "SS Smart HR transaction search",
        mode: "Read only",
        nodeIds: ["hire-findings", "other-hires", "hire-review"],
        lines: [
          { id: "read-findings", kind: "read", text: "Read complete UCPath transaction findings for the proposed hire.", nodeIds: ["hire-findings"] },
          { id: "approve-path", kind: "action", text: "Review the findings and approve the new or existing person hire path.", nodeIds: ["hire-review"] }
        ],
        fields: [
          {
            id: "scan-completeness",
            operatorField: "Scan completeness",
            source: {
              origin: "UCPath",
              detail: "Completeness of the UCPath findings scan.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Scan completeness" }
            }
          },
          {
            id: "observed-at",
            operatorField: "Observed at",
            source: {
              origin: "UCPath",
              detail: "When the findings were observed.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Observed at" }
            }
          },
          {
            id: "transaction",
            operatorField: "Transaction",
            source: {
              origin: "UCPath",
              detail: "Transaction number in a finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Transaction" }
            }
          },
          {
            id: "approval-status",
            operatorField: "Approval status",
            source: {
              origin: "UCPath",
              detail: "Status in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Approval status" }
            }
          },
          {
            id: "ucpath-name",
            operatorField: "UCPath name",
            source: {
              origin: "UCPath",
              detail: "Name shown in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "UCPath name" }
            }
          },
          {
            id: "employee-id",
            operatorField: "Employee ID",
            source: {
              origin: "UCPath",
              detail: "Employee ID shown in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Employee ID" }
            }
          },
          {
            id: "effective-date",
            operatorField: "Effective date",
            source: {
              origin: "UCPath",
              detail: "Effective date shown in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Effective date" }
            }
          },
          {
            id: "position",
            operatorField: "Position",
            source: {
              origin: "UCPath",
              detail: "Position shown in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Position" }
            }
          },
          {
            id: "tracker-profile-id",
            operatorField: "Tracker Profile ID",
            source: {
              origin: "UCPath",
              detail: "Tracker profile ID shown in a transaction finding.",
              chain: [],
              read: { stepKey: "hire-review", page: "SS Smart HR transaction search", field: "Tracker Profile ID" }
            }
          }
        ]
      }
    ],
    branchLabels: [],
    picks: [{ nodeId: "hire-review", title: "UCPath matches", columns: ["Name", "UCPath check", "Employee ID"],
      rows: [{ cells: ["Morrow, Bea", "Name needs your confirmation", "10000001"], warningCell: 1 }],
      question: { title: "Use an existing person", context: "Pick and confirm an eligible UCPath match in Logs. An unconfirmed match asks for an additional confirmation; a person under another name cannot be picked." },
      when: [{ "hire-approval": ["existing-person"] }],
    }],
    decisions: [{ id: "hire-approval", label: "Approve the hire path", reads: { nodeId: "hire-review", fieldPath: "decision" },
      nodeIds: ["hire-review"], initial: { by: "hire-match", values: { "existing-person": "existing-person", "review-required": "existing-person" }, otherwise: "new-hire" },
      outcomes: [
        { value: "new-hire", label: "File as a new hire", then: "Checks your approval against the identity, I-9 lookup and complete hire findings before any save.", when: [{ mode: ["new-hire"], "hire-match": ["new-hire", "review-required"], "i9-lookup-result": ["checked"] }] },
        { value: "existing-person", label: "Use an existing person", then: "Uses the candidate you confirm in Logs and plans a concurrent hire without creating an I-9 record.", when: [{ "hire-match": ["existing-person", "review-required"] }] },
      ], cancellation: { label: "Reject and cancel run", then: "Cancels the run before any I-9 or UCPath change is saved." } }],
  } as const,
});
export const MASTER_RESULTS_MANUAL: StepManualDeclaration = {
  off: "manual",
  form: { fields: [] }, produces: {}, skips: ["master-results", "concurrent-master-results"],
};
export const MASTER_RESULTS_STEP = Object.freeze({ ...defineWorkflowStep({ key: "master-results", label: "Fill verified master results" }), system: "local" as const,
  manual: MASTER_RESULTS_MANUAL,
  review: {
    when: [{ "dry-run": ["false"] }],
    pages: [
      {
        id: "onboarding-roster",
        title: "Onboarding roster",
        mode: "Fill form",
        nodeIds: ["master-results", "concurrent-master-results"],
        lines: [
          {
            id: "fill-results",
            kind: "action",
            text: "Fill verified hire results through the roster version captured for this run.",
            nodeIds: ["master-results", "concurrent-master-results"]
          },
          {
            id: "confirm-results",
            kind: "check",
            text: "Retain the result-cell receipt or the reason the roster needs review.",
            nodeIds: ["master-results", "concurrent-master-results"]
          }
        ],
        fields: [
          ...[["employee-id", "Employee ID", "10000001"], ["transaction-number", "Transaction number", "T009000001"]].map(([id, label, example]) => ({ id, label, example,
            taskFields: ["master-results", "concurrent-master-results"].map(nodeId => ({ nodeId, kind: "input" as const, fieldPath: "values.value" })),
            source: { origin: "Verified UCPath hire receipt", detail: `${label} is written only from the verified receipt, through the captured roster version; Employee ID is left alone when the receipt has none.`,
              read: { stepKey: "ucpath-hire", page: "SS Smart HR transaction detail", field: label === "Employee ID" ? "Employee ID" : "Transaction" }, chain: [] } })),
        ]
      }
    ],
    branchLabels: [],
    decisions: [["master-result-new", "master-results"], ["master-result-existing", "concurrent-master-results"]].map(([id, nodeId]) => ({
      id, label: "Master result cells", reads: { nodeId, fieldPath: "receiptState" }, nodeIds: [nodeId], initial: "applied", outcomes: [
        { value: "applied", label: "Verified results filled", then: "Finishes as Hire filed with the verified results in the captured roster." },
        { value: "resolve-required", label: "Roster needs review", then: "Finishes as Master needs review; the hire is verified, but the result cells need your review." },
        { value: "refused", label: "Roster update refused", then: "Finishes as Master needs review; the hire is verified, and the refused result-cell update is retained for your review." },
      ],
    })),
  } as const,
});
