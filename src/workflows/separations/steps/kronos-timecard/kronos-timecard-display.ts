import type { WorkflowGroupOptions } from "../../../../workflow-kit/workflow-definition.js";

export const KRONOS_TIMECARD_DISPLAY = {
  description: "Find the employee's Kronos timecard, read the punches and reconcile the separation dates.",
  system: "new-kronos",
  operatorFields: [
    { label: "Kronos employee", example: "Quillan, Petra A.", sources: [{ nodeId: "timecard-search", kind: "output", fieldPath: "matched.displayName" }] },
    { label: "Last day worked", example: "4/25/2031", sources: [{ nodeId: "dates", kind: "output", fieldPath: "lastDayWorked" }] },
    { label: "Separation date", example: "4/26/2031", sources: [{ nodeId: "dates", kind: "output", fieldPath: "separationDate" }] },
    { label: "Termination effective date", example: "4/27/2031", sources: [{ nodeId: "dates", kind: "output", fieldPath: "terminationEffectiveDate" }] },
  ],
  review: {
    pages: [
      {
        id: "employee-search",
        title: "Employee Search",
        mode: "Read only",
        nodeIds: ["timecard-search"],
        lines: [
          { id: "find-employee", kind: "action", text: "Find and verify the employee in Kronos.", nodeIds: ["timecard-search"] },
          { id: "search", kind: "click", target: "Search", nodeIds: ["timecard-search"] },
        ],
        fields: [
          {
            id: "kronos-employee",
            operatorField: "Kronos employee",
            source: {
              origin: "Kronos",
              detail: "Name displayed for the matched employee.",
              chain: [],
              read: { stepKey: "kronos-timecard", page: "Employee Search", field: "Kronos employee" }
            }
          }
        ]
      },
      {
        id: "timecard",
        title: "Timecard",
        mode: "Read only",
        nodeIds: ["timecard", "dates"],
        lines: [
          { id: "read-period", kind: "action", text: "Open the timecard and apply the separation window.", nodeIds: ["timecard"] },
          { id: "read-punches", kind: "read", text: "Read punches, leave and pay codes for the applied window.", nodeIds: ["timecard"] },
          { id: "reconcile-dates", kind: "check", text: "Reconcile last day worked and separation dates with the Kuali plan.", nodeIds: ["dates"] }
        ],
        fields: [
          {
            id: "last-day-worked",
            operatorField: "Last day worked",
            source: {
              origin: "Kronos and Kuali",
              detail: "Date reconciled from the timecard and separation document.",
              chain: [
                { label: "Kronos timecard", detail: "Last punch and leave evidence in the selected window." },
                { label: "Kuali request", detail: "Date stated on the separation document." }
              ],
              read: { stepKey: "kronos-timecard", page: "Timecard", field: "Last day worked" }
            }
          },
          {
            id: "separation-date",
            operatorField: "Separation date",
            source: {
              origin: "Kronos and Kuali",
              detail: "Separation date after timecard reconciliation.",
              chain: [],
              read: { stepKey: "kronos-timecard", page: "Timecard", field: "Separation date" }
            }
          },
          {
            id: "termination-effective-date",
            operatorField: "Termination effective date",
            source: {
              origin: "Reconciled dates",
              detail: "Effective termination date derived from the reconciled separation date.",
              chain: [],
              read: { stepKey: "kronos-timecard", page: "Timecard", field: "Termination effective date" }
            }
          }
        ]
      }
    ],
    branchLabels: []
  } as const,
} satisfies WorkflowGroupOptions;
