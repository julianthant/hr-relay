import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";
import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { HIRE_SETUP_PAGES } from "./hire-review-ucpath-pages.js";

export const UCPATH_HIRE_MANUAL: StepManualDeclaration = {
  off: "manual",
  form: { fields: [] }, produces: {}, skips: ["hire-create", "hire-receipt", "concurrent-hire-create", "concurrent-hire-receipt"],
  skipsGatesAndTransactions: true,
};
const wizardWhen = [{ "i9-route": ["create"] }, { "dry-run": ["true"] }] as const;
export const UCPATH_HIRE_STEP = Object.freeze({ ...defineWorkflowStep({ key: "ucpath-hire", label: "File and verify the UCPath hire" }), system: "ucpath" as const,
  manual: UCPATH_HIRE_MANUAL,
  review: {
    pages: [
      ...HIRE_SETUP_PAGES.map(page => ({ ...page, when: "when" in page ? page.when : wizardWhen })),
      {
        id: "job-data",
        when: wizardWhen,
        title: "Job Data",
        mode: "Fill form",
        nodeIds: ["hire-create", "concurrent-hire-create"],
        lines: [
          {
            id: "job",
            kind: "action",
            text: "Fill position, classification, expected end date and hourly pay details.",
            nodeIds: ["hire-create", "concurrent-hire-create"]
          },
          { id: "verify-job", kind: "check", text: "Read every staged job and pay value back.", nodeIds: ["hire-create", "concurrent-hire-create"] },
          { id: "earnings", kind: "check", text: "Open Earns Dist and retain the wizard evidence; for a new hire, also open Employee Experience.", nodeIds: ["hire-create", "concurrent-hire-create"] }
        ],
        fields: [
          {
            id: "job-data-position-number",
            label: "Position number",
            example: "12345678",
            transactionFields: [
              { nodeId: "hire-create", kind: "input", fieldPath: "employee.positionNumber" },
              { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "employee.positionNumber" }
            ],
            source: { origin: "Reviewed hire data", detail: "Use the validated job and pay values from the reviewed hire data, formatted for UCPath.", chain: [] }
          },
          {
            id: "job-data-employee-classification",
            label: "Employee classification",
            example: "5",
            transactionFields: [
              { nodeId: "hire-create", kind: "input", fieldPath: "employee.employeeClassification" },
              { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "employee.employeeClassification" }
            ],
            source: { origin: "Reviewed hire data", detail: "Use the validated job and pay values from the reviewed hire data, formatted for UCPath.", chain: [] }
          },
          {
            id: "job-data-expected-job-end-date",
            label: "Expected job end date",
            example: "06/30/2027",
            transactionFields: [
              { nodeId: "hire-create", kind: "input", fieldPath: "employee.expectedJobEndDate" },
              { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "employee.expectedJobEndDate" }
            ],
            source: { origin: "Reviewed hire data", detail: "Use the validated job and pay values from the reviewed hire data, formatted for UCPath.", chain: [] }
          },
          {
            id: "job-data-hourly-rate",
            label: "Hourly rate",
            example: "17.75",
            transactionFields: [
              { nodeId: "hire-create", kind: "input", fieldPath: "employee.hourlyRateMinor" },
              { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "employee.hourlyRateMinor" }
            ],
            source: { origin: "Reviewed hire data", detail: "Use the validated job and pay values from the reviewed hire data, formatted for UCPath.", chain: [] }
          },
          {
            id: "job-data-compensation-rate-code",
            label: "Compensation rate code",
            constant: { nodeIds: ["hire-create", "concurrent-hire-create"], value: "UCHRLY" },
            source: { origin: "Workflow rule", detail: "Use the declared hourly compensation rate code.", chain: [] }
          },
          {
            id: "job-data-compensation-frequency",
            label: "Compensation frequency",
            constant: { nodeIds: ["hire-create", "concurrent-hire-create"], value: "H" },
            source: { origin: "Workflow rule", detail: "Use the declared hourly compensation frequency.", chain: [] }
          }
        ]
      },
      {
        id: "hire-submission",
        title: "Personal Data",
        mode: "Fill form",
        when: wizardWhen,
        nodeIds: ["hire-create", "concurrent-hire-create"],
        lines: [
          {
            id: "comments",
            kind: "action",
            text: "Return to Personal Data, fill the comments and verify the resolved person.",
            nodeIds: ["hire-create", "concurrent-hire-create"]
          },
          { id: "submit", kind: "click", target: "Save and Submit", nodeIds: ["hire-create"],
            when: [{ "dry-run": ["false"], "hire-create": ["saved", "unconfirmed"] }] }
        ],
        fields: [
          {
            id: "hire-submission-comments",
            label: "Comments",
            example: { by: "i9-route", values: { existing: "Concurrent Hire as Dining Student Effective 09/11/2026. PCN 12345678. Job number #R123." }, otherwise: "New Dining Student Hire Effective 09/11/2026. Job number #R123." },
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "comments" }, { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "comments" }],
            source: { origin: "Approved hire explanation", detail: "Both UCPath comment fields receive the reviewed hire explanation.", chain: [] }
          },
          {
            id: "hire-submission-initiator-comments",
            label: "Initiator comments",
            example: { by: "i9-route", values: { existing: "Concurrent Hire as Dining Student Effective 09/11/2026. PCN 12345678. Job number #R123." }, otherwise: "New Dining Student Hire Effective 09/11/2026. Job number #R123." },
            transactionFields: [{ nodeId: "hire-create", kind: "input", fieldPath: "comments" }, { nodeId: "concurrent-hire-create", kind: "input", fieldPath: "comments" }],
            source: { origin: "Approved hire explanation", detail: "Both UCPath comment fields receive the reviewed hire explanation.", chain: [] }
          }
        ]
      },
      {
        id: "hire-receipt",
        title: "SS Smart HR transaction detail",
        mode: "Read only",
        when: [{ "dry-run": ["false"], "i9-route": ["create"] }],
        nodeIds: ["hire-receipt", "concurrent-hire-receipt"],
        lines: [
          {
            id: "receipt",
            kind: "check",
            text: "Read the exact filed transaction number and current status again.",
            nodeIds: ["hire-receipt", "concurrent-hire-receipt"]
          }
        ],
        fields: [
          ...[["transaction", "Transaction", "transactionId", "T009000001"], ["approval-status", "Approval status", "approvalStatus", "Pending"],
            ["employee-id", "Employee ID", "emplId", "10000001"]].map(([id, label, path, example]) => ({ id, label, example,
            taskFields: ["hire-receipt", "concurrent-hire-receipt"].map(nodeId => ({ nodeId, kind: "output" as const, fieldPath: path })),
            source: { origin: "UCPath hire receipt", detail: `${label} independently read from the exact filed hire transaction.`, chain: [] } })),
        ]
      }
    ],
    branchLabels: [],
    transactionHolds: [{ nodeId: "concurrent-hire-create", failureCode: "UCPATH_CONCURRENT_HIRE_UNVERIFIED" }]
  } as const,
});
