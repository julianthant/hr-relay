import type { StepManualDeclaration } from "../../../../models/workflow/step-omission.js";
import { defineWorkflowStep } from "../../../../workflow-kit/workflow.js";

export const I9_CREATION_MANUAL: StepManualDeclaration = {
  off: "manual",
  form: { fields: [] }, produces: {}, skips: ["write-plan", "i9-route", "i9-profile-plan", "i9-profile-save", "i9-remote-create"],
  skipsGatesAndTransactions: true,
};
export const I9_CREATION_STEP = Object.freeze({ ...defineWorkflowStep({ key: "i9-creation", label: "Create or reuse the I-9 record" }), system: "i9" as const,
  manual: I9_CREATION_MANUAL,
  review: {
    pages: [
      {
        id: "new-employee",
        title: "Create new I9: new employee",
        mode: "Fill form",
        nodeIds: ["i9-profile-save"],
        lines: [
          { id: "profile", kind: "action", text: "Fill and verify the reviewed employee profile and worksite.", nodeIds: ["i9-profile-save"] },
          { id: "save-profile", kind: "click", target: "Save & Continue", nodeIds: ["i9-profile-save"], when: [{ "dry-run": ["false"], "i9-profile-save": ["saved", "unconfirmed"] }] }
        ],
        fields: [
          {
            id: "new-employee-first-name",
            label: "First name",
            example: "Bea",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "firstName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.",
              read: { stepKey: "crm-data", page: "Onboarding roster", field: "Legal name" }, chain: [] }
          },
          {
            id: "new-employee-last-name",
            label: "Last name",
            example: "Morrow",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "lastName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.",
              read: { stepKey: "crm-data", page: "Onboarding roster", field: "Legal name" }, chain: [] }
          },
          {
            id: "new-employee-middle-name",
            label: "Middle name",
            example: "Avery",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "middleName" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.",
              read: { stepKey: "crm-data", page: "Onboarding roster", field: "Legal name" }, chain: [] }
          },
          {
            id: "new-employee-date-of-birth",
            label: "Date of birth",
            example: "01/14/2000",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "dob" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.", chain: [] }
          },
          {
            id: "new-employee-ssn",
            label: "SSN",
            example: "Not provided",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "ssn" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.", chain: [] }
          },
          {
            id: "new-employee-email",
            label: "Email",
            example: "bea.morrow@example.test",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "email" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.", chain: [] }
          },
          {
            id: "new-employee-worksite",
            label: "Worksite",
            example: "6-000412 Dining",
            transactionFields: [{ nodeId: "i9-profile-save", kind: "input", fieldPath: "departmentNumber" }],
            source: { origin: "Reviewed hire data", detail: "Use the validated hire identity and department from CRM and the saved roster.", chain: [] }
          }
        ]
      },
      {
        id: "remote-i9",
        title: "Remote - Section 1 Only",
        mode: "Fill form",
        nodeIds: ["i9-remote-create"],
        lines: [
          { id: "remote", kind: "action", text: "Select Remote - Section 1 Only and the reviewed start date.", nodeIds: ["i9-remote-create"] },
          { id: "create", kind: "click", target: "Create I-9", nodeIds: ["i9-remote-create"], when: [{ "dry-run": ["false"], "i9-remote-create": ["saved", "unconfirmed"] }] }
        ],
        fields: [
          {
            id: "remote-i9-profile-id",
            label: "Profile ID",
            example: "900001",
            transactionFields: [{ nodeId: "i9-remote-create", kind: "input", fieldPath: "profileId" }],
            source: { origin: "Verified profile and reviewed hire data", detail: "Use the ID independently verified after saving the I-9 profile.", chain: [] }
          },
          {
            id: "remote-i9-start-date",
            label: "Start date",
            example: "09/11/2026",
            transactionFields: [{ nodeId: "i9-remote-create", kind: "input", fieldPath: "startDate" }],
            source: { origin: "Verified profile and reviewed hire data", detail: "Use the effective date from the reviewed hire data.", chain: [] }
          },
          {
            id: "remote-i9-i-9-type",
            label: "I-9 type",
            constant: { nodeIds: ["i9-remote-create"], value: "Remote - Section 1 Only" },
            source: { origin: "Workflow rule", detail: "The declared I-9 creation path uses Remote - Section 1 Only.", chain: [] }
          }
        ]
      }
    ],
    decisions: [{ id: "write-path", label: "Reviewed hire plan", reads: { nodeId: "write-plan", fieldPath: "hire.mode" },
      nodeIds: ["write-plan"], when: [{ "hire-approval": ["new-hire"] }],
      initial: { by: "i9-status", values: { "unable-to-access": "ONBOARDING_WRITE_REVIEW_REFUSED" }, otherwise: "new-hire" }, outcomes: [
        { value: "new-hire", label: "New hire approved", then: "Creates or reuses the I-9 record before filing the hire." },
      ] },
      { id: "existing-write-path", label: "Reviewed existing-person hire plan", reads: { nodeId: "write-plan", fieldPath: "hire.mode" },
        nodeIds: ["write-plan"], when: [{ "hire-approval": ["existing-person"] }], initial: "rehire", outcomes: [
        { value: "rehire", label: "Existing person approved", then: "Uses the approved Employee ID for the concurrent hire preview. Filing requires independent saved-mode evidence." },
      ] }],
    branches: [{ nodeId: "i9-route", label: "I-9 record path", initial: { by: "hire-approval", values: { "existing-person": "existing" }, otherwise: "create" } }],
    branchLabels: [
      { nodeId: "i9-route", outcome: "create", label: "Create a new I-9 record" },
      { nodeId: "i9-route", outcome: "existing", label: "Use the existing person" }
    ],
    outcomes: [
      { nodeId: "i9-route", value: "create", then: "Creates an I-9 profile and remote record for the new hire, then continues." },
      { nodeId: "i9-route", value: "existing", then: "Uses the confirmed existing person without creating an I-9 record, then continues." }
    ]
  } as const,
});
