import { failureBrowserScreenshots, type LogDecisionExample } from "./log-failure-examples.js";

export const logFailureResolutionExamples = [
  {
    "id": "identity-mismatch",
    "label": "Unexpected employee",
    "category": "Failures",
    "entry": {
      "id": "identity-mismatch",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Which Alex Morgan is this run about?",
        "state": "failed",
        "message": "Expected DEMO-1042. The browser showed DEMO-2088.",
        "attemptedAction": "read employee ID",
        "screenshots": failureBrowserScreenshots,
        "footer": "No write attempted",
        "served": {
          "type": "pick-person",
          "title": "Which Alex Morgan is this run about?",
          "context": "UCPath found 3 people with this name.",
          "options": [
            {
              "id": "confirm",
              "label": "Confirm",
              "hint": "Continue with the picked person.",
              "send": {
                "via": "action",
                "actionKey": "identity-mismatch-0"
              },
              "recommended": true,
              "input": {
                "kind": "candidate",
                "table": {
                  "title": "Search results",
                  "columns": [
                    {
                      "id": "name",
                      "label": "Name"
                    },
                    {
                      "id": "detail",
                      "label": "Details"
                    }
                  ],
                  "rows": [
                    {
                      "id": "DEMO-1042",
                      "name": "Morgan, Alex",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alex"
                        },
                        {
                          "columnId": "detail",
                          "value": "Campus Services · Student Assistant"
                        }
                      ]
                    },
                    {
                      "id": "DEMO-2196",
                      "name": "Morgan, Alex",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alex"
                        },
                        {
                          "columnId": "detail",
                          "value": "Library · Student Assistant"
                        }
                      ]
                    },
                    {
                      "id": "DEMO-3094",
                      "name": "Morgan, Alex",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alex"
                        },
                        {
                          "columnId": "detail",
                          "value": "Facilities · Staff"
                        }
                      ]
                    }
                  ]
                }
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "configuration",
    "label": "System could not open",
    "category": "Failures",
    "entry": {
      "id": "configuration",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Open browser sessions",
        "state": "failed",
        "message": "The configured UCPath address is unavailable.",
        "attemptedAction": "open UCPath",
        "unavailableCapture": "UCPath did not open. No screenshot was captured.",
        "footer": "Run stopped before any write"
      }
    }
  },
  {
    "id": "implementation",
    "label": "Submit button unavailable",
    "category": "Failures",
    "entry": {
      "id": "implementation",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "The Submit button was disabled.",
        "attemptedAction": "click Save and Submit",
        "lastCompleted": "Required fields filled",
        "screenshots": failureBrowserScreenshots,
        "footer": "Not submitted",
        "served": {
          "type": "failed-retryable",
          "title": "File termination",
          "options": [
            {
              "id": "implementation-0",
              "label": "Retry step",
              "hint": "Continued from the failed action.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "implementation-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "failure-unavailable",
    "label": "Failure capture unavailable",
    "category": "Failures",
    "entry": {
      "id": "failure-unavailable",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "The recorded failure and browser captures could not be loaded.",
        "attemptedAction": "last action unavailable",
        "unavailableCapture": "The browser captures could not be loaded.",
        "footer": "Write state unavailable · run held",
        "served": {
          "type": "failed-retryable",
          "title": "File termination",
          "options": [
            {
              "id": "failure-unavailable-0",
              "label": "Refresh",
              "hint": "The retained result is still unavailable. The run remains held.",
              "send": {
                "via": "action",
                "actionKey": "failure-unavailable-0"
              }
            }
          ]
        }
      }
    }
  },
] as const satisfies readonly LogDecisionExample[];
