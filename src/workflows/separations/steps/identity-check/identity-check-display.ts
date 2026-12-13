import type { WorkflowGroupOptions } from "../../../../workflow-kit/workflow-definition.js";

export const IDENTITY_CHECK_DISPLAY = {
  description: "Search UCPath by the Employee ID on the Kuali document, read the job summary, choose the active job and match its department to the Kuali option.",
  system: "ucpath",
  operatorFields: [
    { label: "Searched Employee ID", example: "10000001", sources: [{ nodeId: "subject", kind: "output", fieldPath: "searchedEmployeeId" }] },
    { label: "Employee ID", example: "10000001", sources: [{ nodeId: "subject", kind: "output", fieldPath: "emplId" }] },
    { label: "HR status", example: "Active", sources: [{ nodeId: "employment", kind: "output", fieldPath: "hrStatus" }] },
    { label: "Department", example: "CAMPUS DINING OPERATIONS", sources: [{ nodeId: "employment", kind: "output", fieldPath: "department" }] },
    { label: "Payroll title", example: "Fictional analyst", sources: [{ nodeId: "employment", kind: "output", fieldPath: "payrollTitle" }] },
    { label: "Kuali department option", example: "Campus Dining", sources: [{ nodeId: "department-option", kind: "output", fieldPath: "option" }] },
  ],
  review: {
    pages: [
      {
        id: "person-org-search",
        title: "Person Organizational Summary search",
        mode: "Read only",
        nodeIds: ["name-search", "subject"],
        lines: [
          { id: "search-employee-id", kind: "action", text: "Search UCPath for the employee by the Employee ID on the Kuali document.", nodeIds: ["name-search"] },
          { id: "search", kind: "click", target: "Search", nodeIds: ["name-search"] },
          { id: "select-subject", kind: "check", text: "Confirm the exact Employee ID in UCPath.", nodeIds: ["subject"] }
        ],
        fields: [
          {
            id: "searched-employee-id",
            operatorField: "Searched Employee ID",
            source: {
              origin: "Kuali document",
              detail: "Employee ID used for the UCPath search.",
              chain: [
                {
                  label: "Document Employee ID",
                  detail: "Read on the Kuali separation request.",
                  read: { stepKey: "kuali-extraction", page: "Kuali RRSS Separation Request Form", field: "Employee ID" }
                }
              ],
              read: { stepKey: "identity-check", page: "Person Organizational Summary search", field: "Searched Employee ID" }
            }
          },
          {
            id: "employee-id",
            operatorField: "Employee ID",
            source: {
              origin: "UCPath",
              detail: "Employee ID of the resolved separation subject.",
              chain: [],
              read: { stepKey: "identity-check", page: "Person Organizational Summary search", field: "Employee ID" }
            }
          }
        ]
      },
      {
        id: "job-summary",
        title: "Workforce Job Summary",
        mode: "Read only",
        nodeIds: ["job-summary", "employment", "department-option"],
        lines: [
          { id: "read-jobs", kind: "read", text: "Read the employee’s job summary and identify the active job.", nodeIds: ["job-summary", "employment"] },
          { id: "match-department", kind: "check", text: "Match its department with the option on the Kuali document.", nodeIds: ["department-option"] }
        ],
        fields: [
          {
            id: "hr-status",
            operatorField: "HR status",
            source: {
              origin: "UCPath",
              detail: "HR status for the selected active employment.",
              chain: [],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "HR status" }
            }
          },
          {
            id: "department",
            operatorField: "Department",
            source: {
              origin: "UCPath",
              detail: "Department for the selected active employment.",
              chain: [],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Department" }
            }
          },
          {
            id: "payroll-title",
            operatorField: "Payroll title",
            source: {
              origin: "UCPath",
              detail: "Payroll title for the selected active employment.",
              chain: [],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Payroll title" }
            }
          },
          {
            id: "kuali-department-option",
            operatorField: "Kuali department option",
            source: {
              origin: "Kuali and UCPath",
              detail: "Kuali option matched to the selected UCPath department.",
              chain: [
                {
                  label: "UCPath department",
                  detail: "Read from the selected active job.",
                  read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Department" }
                },
                { label: "Kuali options", detail: "Read from the separation request." }
              ],
              read: { stepKey: "identity-check", page: "Workforce Job Summary", field: "Kuali department option" }
            }
          }
        ]
      }
    ],
    branchLabels: []
  } as const,
} satisfies WorkflowGroupOptions;

export const IDENTITY_REVIEW_DISPLAY = {
  description: "Compare the document with UCPath and wait for your approval when they do not agree.",
  system: "local",
  operatorFields: [
    { label: "UCPath name", example: "Quillan, Petra A.", sources: [{ nodeId: "comparison", kind: "output", fieldPath: "packet.ucpathName" }] },
    { label: "Document name", example: "Quillan, Petra A.", sources: [{ nodeId: "comparison", kind: "output", fieldPath: "packet.documentName" }] },
  ],
  review: {
    pages: [
      {
        id: "identity-review",
        title: "Identity comparison",
        mode: "Read only",
        nodeIds: ["comparison", "identity-approval", "approval"],
        lines: [
          { id: "compare-identities", kind: "check", text: "Compare document and UCPath identity evidence.", nodeIds: ["comparison"] },
          { id: "request-approval", kind: "action", text: "Request operator approval when the names or identifiers require it.", nodeIds: ["identity-approval"], when: [{ "identity-result": ["true"] }] },
          { id: "verify-approval", kind: "check", text: "Verify the approval against the comparison evidence.", nodeIds: ["approval"] }
        ],
        fields: [
          {
            id: "ucpath-name",
            operatorField: "UCPath name",
            source: {
              origin: "UCPath",
              detail: "Name in the selected UCPath record.",
              chain: [{ label: "UCPath result", detail: "Read the name of the UCPath person selected for comparison." }],
              read: { stepKey: "identity-review", page: "Identity comparison", field: "UCPath name" }
            }
          },
          {
            id: "document-name",
            operatorField: "Document name",
            source: {
              origin: "Kuali",
              detail: "Name read from the Kuali separation request.",
              chain: [],
              read: { stepKey: "kuali-extraction", page: "Kuali RRSS Separation Request Form", field: "Employee" }
            }
          }
        ]
      }
    ],
    branchLabels: [],
    decisions: [{
      id: "identity-result", label: "Identity result", reads: { nodeId: "comparison", fieldPath: "approvalRequired" },
      nodeIds: ["comparison", "identity-approval", "approval"], initial: "false",
      outcomes: [
        { value: "false", label: "Identity agrees", then: "Continues with the verified identity." },
        { value: "true", label: "Identity needs approval", then: "Waits for you to approve or correct the identity in Logs before anything is filed.", stops: true },
      ],
    }],
  } as const,
} satisfies WorkflowGroupOptions;
