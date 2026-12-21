import { expectedReferenceStages } from "./reference-check-graph.js";

export const personLookupReferenceStages = expectedReferenceStages(["start", "matching", "search-identity", "crm-identity", "active-status"]);

export const personLookupWorkflowPresentation = {
  "timeline": [
    { key: "reference-check", label: "Reference spreadsheets", nodes: personLookupReferenceStages.flatMap(stage => stage.timelineNodes) },
    {
      "key": "searching",
      "label": "Search for person",
      "nodes": [
        {
          "id": "searching",
          "label": "Search for person"
        },
        {
          "id": "matching",
          "label": "Match person"
        },
        {
          "id": "search-identity",
          "label": "Resolve UCPath identity"
        }
      ]
    },
    {
      "key": "cross-verify",
      "label": "Cross-check identity",
      "nodes": [
        {
          "id": "cross-verify",
          "label": "Cross-check identity"
        },
        {
          "id": "crm-identity",
          "label": "Resolve cross-checked identity"
        },
        {
          "id": "crm-selected-record",
          "label": "Verify selected CRM record"
        },
        {
          "id": "crm-results",
          "label": "Read unresolved CRM results"
        }
      ]
    },
    {
      "key": "active-status",
      "label": "Read employment status",
      "nodes": [
        {
          "id": "verify-crm-recovery",
          "label": "Verify CRM recovery eligibility"
        },
        {
          "id": "crm-only-recovery",
          "label": "Searching"
        },
        {
          "id": "active-status",
          "label": "Read employment status"
        }
      ]
    },
    {
      "key": "crm-dates",
      "label": "Read CRM dates",
      "nodes": [
        {
          "id": "crm-dates",
          "label": "CRM Dates"
        }
      ]
    }
  ],
  "stepOmissions": [
    {
      "step": "searching",
      "form": {
        "fields": [
          {
            "key": "emplId",
            "label": "Employee ID",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.emplId"
            },
            "kind": "eid"
          },
          {
            "key": "name",
            "label": "Name",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.name"
            },
            "kind": "text"
          },
          {
            "key": "department",
            "label": "Department",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.department"
            },
            "kind": "text"
          },
          {
            "key": "jobTitle",
            "label": "Job title",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.jobTitle"
            },
            "kind": "text"
          },
          {
            "key": "hrStatus",
            "label": "HR status",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.hrStatus"
            },
            "kind": "text"
          },
          {
            "key": "employeeStatus",
            "label": "Employee status",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.employeeStatus"
            },
            "kind": "enum",
            "values": [
              "active",
              "inactive",
              "terminated",
              "unknown"
            ]
          },
          {
            "key": "hdh",
            "label": "HDH employee",
            "replaces": {
              "nodeId": "search-identity",
              "path": "selected.hdh"
            },
            "kind": "boolean"
          }
        ]
      },
      "produces": [
        "searching",
        "matching",
        "search-identity"
      ]
    },
    {
      "step": "cross-verify",
      "form": {
        "fields": [
          {
            "key": "name",
            "label": "CRM name",
            "replaces": {
              "nodeId": "crm-identity",
              "path": "crmIdentity.name"
            },
            "kind": "text"
          },
          {
            "key": "firstDayOfService",
            "label": "Start date",
            "replaces": {
              "nodeId": "crm-identity",
              "path": "crmIdentity.firstDayOfService"
            },
            "kind": "us-date"
          }
        ]
      },
      "produces": [
        "crm-identity"
      ],
      "skips": [
        "cross-verify"
      ]
    },
    {
      "step": "active-status",
      "form": {
        "fields": [
          {
            "key": "state",
            "label": "Status",
            "replaces": {
              "nodeId": "active-status",
              "path": "state"
            },
            "kind": "enum",
            "values": [
              "active",
              "inactive"
            ]
          },
          {
            "key": "hrStatus",
            "label": "HR status",
            "optional": true,
            "replaces": {
              "nodeId": "active-status",
              "path": "details.hrStatus"
            },
            "kind": "text"
          },
          {
            "key": "startDate",
            "label": "Start date",
            "optional": true,
            "replaces": {
              "nodeId": "active-status",
              "path": "details.startDate"
            },
            "kind": "us-date"
          },
          {
            "key": "endDate",
            "label": "End date",
            "optional": true,
            "replaces": {
              "nodeId": "active-status",
              "path": "details.endDate"
            },
            "kind": "us-date"
          },
          {
            "key": "terminationReason",
            "label": "Termination reason",
            "optional": true,
            "replaces": {
              "nodeId": "active-status",
              "path": "details.terminationReason"
            },
            "kind": "text"
          },
          {
            "key": "ucpath",
            "label": "Found in UCPath",
            "replaces": {
              "nodeId": "active-status",
              "path": "details.ucpath"
            },
            "kind": "enum",
            "values": [
              "Found",
              "Not found"
            ]
          }
        ]
      },
      "produces": [
        "active-status"
      ],
      "skips": [
        "verify-crm-recovery",
        "crm-only-recovery"
      ]
    },
    {
      "step": "crm-dates",
      "form": {
        "fields": [
          {
            "key": "employmentDate",
            "label": "Employment date",
            "replaces": {
              "nodeId": "crm-dates",
              "path": "employmentDate"
            },
            "kind": "iso-date"
          },
          {
            "key": "oathDate",
            "label": "Oath date",
            "replaces": {
              "nodeId": "crm-dates",
              "path": "oathDate"
            },
            "kind": "iso-date"
          }
        ]
      },
      "produces": [
        "crm-dates"
      ]
    }
  ]
};
