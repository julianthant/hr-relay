import type { LogDecisionExample } from "./log-failure-examples.js";

export const logReviewResolutionExamples = [
  {
    "id": "review-employment",
    "label": "Employment record differs",
    "category": "Review",
    "entry": {
      "id": "review-employment",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Confirm the employment record",
        "state": "review",
        "comparison": [
          {
            "label": "Employee ID",
            "expected": "DEMO-1042",
            "observed": "DEMO-1042"
          },
          {
            "label": "Record",
            "expected": "0",
            "observed": "0"
          },
          {
            "label": "Status",
            "expected": "Active",
            "observed": "Inactive"
          }
        ],
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-job.svg",
            "alt": "Employment record",
            "time": "09:31:23",
            "width": 850,
            "height": 300,
            "label": "Employment record",
            "kind": "browser",
            "system": "UCPath"
          }
        ],
        "footer": "Employment status differs from the request",
        "served": {
          "type": "identity-mismatch",
          "title": "Confirm the employment record",
          "choiceLabel": "Next step",
          "options": [
            {
              "id": "review-employment-0",
              "label": "Use record 0",
              "hint": "Continued with employment record 0.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "review-employment-0"
              }
            },
            {
              "id": "review-employment-1",
              "label": "Reject record",
              "hint": "This run stopped before any write.",
              "send": {
                "via": "action",
                "actionKey": "review-employment-1"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "review-fields",
    "label": "A date is needed to continue",
    "category": "Review",
    "entry": {
      "id": "review-fields",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Confirm the last day worked",
        "state": "review",
        "message": "The last day worked is unclear on the request.",
        "screenshots": [
          {
            "src": "/logs-preview/kuali-request.svg",
            "alt": "Source request",
            "time": "09:31:10",
            "width": 850,
            "height": 300,
            "label": "Source request",
            "kind": "browser",
            "system": "Kuali"
          }
        ],
        "footer": "Kuali · source request",
        "served": {
          "type": "identity-mismatch",
          "title": "Confirm the last day worked",
          "options": [
            {
              "id": "review-fields-0",
              "label": "Enter date",
              "hint": "Continued from the held step.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "review-fields-0"
              },
              "input": {
                "kind": "date",
                "label": "Last day worked"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "review-held",
    "label": "Decision currently unavailable",
    "category": "Review",
    "entry": {
      "id": "review-held",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Employee decision unavailable",
        "state": "review",
        "message": "The employee record could not be loaded. The run remains held.",
        "footer": "",
        "served": {
          "type": "identity-mismatch",
          "title": "Employee decision unavailable",
          "options": [
            {
              "id": "review-held-0",
              "label": "Check again",
              "hint": "The record is still unavailable. The run remains held.",
              "send": {
                "via": "action",
                "actionKey": "review-held-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "review-approved",
    "label": "Approved · run continued",
    "category": "Review",
    "entry": {
      "id": "review-approved",
      "kind": "note",
      "time": "09:49:02",
      "message": "Employee match approved. Alex Morgan · DEMO-1042. Continued to Read Workforce Job Summary.",
      "tone": "positive"
    }
  },
] as const satisfies readonly LogDecisionExample[];
