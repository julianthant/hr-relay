import { kualiFailureScreenshots, type LogDecisionExample } from "./log-failure-examples.js";

export const logFailureLookupExamples = [
  {
    "id": "failure-no-write",
    "label": "Source read failed",
    "category": "Failures",
    "entry": {
      "id": "failure-no-write",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Read separation document",
        "state": "failed",
        "message": "The document did not finish loading.",
        "attemptedAction": "read employee ID",
        "screenshots": kualiFailureScreenshots,
        "footer": "No write attempted",
        "served": {
          "type": "failed-retryable",
          "title": "Read separation document",
          "options": [
            {
              "id": "failure-no-write-0",
              "label": "Retry step",
              "hint": "Continued from the failed action.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "failure-no-write-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "employee-not-found",
    "label": "Employee not found",
    "category": "Failures",
    "entry": {
      "id": "employee-not-found",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Look up employee",
        "state": "failed",
        "message": "UCPath has no employee for Alex Morgan where Relay looked.",
        "attemptedAction": "find the employee",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-person.svg",
            "alt": "Employee search",
            "time": "09:32:39",
            "width": 850,
            "height": 340,
            "label": "Employee search",
            "kind": "browser",
            "system": "UCPath"
          }
        ],
        "footer": "No write attempted",
        "served": {
          "type": "correct-value",
          "title": "Look up employee",
          "choiceLabel": "Next step",
          "options": [
            {
              "id": "employee-not-found-check",
              "label": "Check again",
              "hint": "Looking up the employee again.",
              "send": {
                "via": "action",
                "actionKey": "employee-not-found-check"
              }
            },
            {
              "id": "employee-not-found-enter",
              "label": "Enter EID",
              "hint": "Reading this employee in UCPath.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "employee-not-found-enter"
              },
              "input": {
                "kind": "text",
                "label": "Employee ID",
                "placeholder": "8-digit EID from UCPath",
                "pattern": "^\\d{8}$",
                "prefill": "1003187"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "document-not-found",
    "label": "Document not found",
    "category": "Failures",
    "entry": {
      "id": "document-not-found",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Read separation document",
        "state": "failed",
        "message": "Kuali has no separation document 48216 where Relay looked.",
        "attemptedAction": "open the separation document",
        "footer": "No write attempted",
        "served": {
          "type": "correct-value",
          "title": "Read separation document",
          "choiceLabel": "Next step",
          "options": [
            {
              "id": "document-not-found-check",
              "label": "Check again",
              "hint": "Looking for the document again.",
              "send": {
                "via": "action",
                "actionKey": "document-not-found-check"
              }
            },
            {
              "id": "document-not-found-enter",
              "label": "Enter document number",
              "hint": "Opening this document in Kuali.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "document-not-found-enter"
              },
              "input": {
                "kind": "text",
                "label": "Document number",
                "placeholder": "Kuali document number"
              }
            }
          ]
        }
      }
    }
  },
] as const satisfies readonly LogDecisionExample[];
