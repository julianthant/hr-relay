import type { LogDecisionExample } from "./log-failure-examples.js";

export const logReviewExamples = [
  {
    "id": "review-identity",
    "label": "One matching person",
    "category": "Review",
    "entry": {
      "id": "review-identity",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Is this the right person?",
        "state": "review",
        "comparison": [
          {
            "label": "Name",
            "expected": "Alex Morgan",
            "observed": "Morgan, Alex"
          },
          {
            "label": "Employee ID",
            "expected": "DEMO-1042",
            "observed": "DEMO-1042"
          },
          {
            "label": "Department",
            "expected": "Campus Services",
            "observed": "Campus Services"
          }
        ],
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-person.svg",
            "alt": "Matching employee",
            "time": "09:31:17",
            "width": 850,
            "height": 340,
            "label": "Matching employee",
            "kind": "person",
            "system": "UCPath"
          }
        ],
        "footer": "Run is waiting for the employee decision",
        "served": {
          "type": "identity-mismatch",
          "title": "Is this the right person?",
          "choiceLabel": "Next step",
          "options": [
            {
              "id": "approve",
              "label": "Approve match",
              "hint": "The person found is the one the request means.",
              "send": {
                "via": "action",
                "actionKey": "review-identity-approve"
              },
              "recommended": true
            }
          ]
        }
      }
    }
  },
  {
    "id": "review-candidates",
    "label": "Multiple candidates",
    "category": "Review",
    "entry": {
      "id": "review-candidates",
      "kind": "decision",
      "time": "09:31:17",
      "decision": {
        "title": "Which Alex Morgan is this run about?",
        "state": "review",
        "message": "UCPath found 3 people with this name.",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-person.svg",
            "alt": "Possible employee",
            "time": "09:31:17",
            "width": 850,
            "height": 340,
            "label": "Possible employee",
            "kind": "person",
            "system": "UCPath"
          }
        ],
        "footer": "Employee selection required",
        "served": {
          "type": "pick-person",
          "title": "Which Alex Morgan is this run about?",
          "context": "UCPath found 3 people with this name.",
          "options": [
            {
              "id": "review-candidates-0",
              "label": "Confirm",
              "hint": "Continue with the picked person.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "review-candidates-0"
              },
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
                      "id": "eid",
                      "label": "Employee ID"
                    },
                    {
                      "id": "department",
                      "label": "Department"
                    },
                    {
                      "id": "status",
                      "label": "HR status"
                    }
                  ],
                  "rows": [
                    {
                      "id": "10000001",
                      "name": "Morgan, Alex A.",
                      "eid": "10000001",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alex A."
                        },
                        {
                          "columnId": "eid",
                          "value": "10000001"
                        },
                        {
                          "columnId": "department",
                          "value": "Campus Dining Operations"
                        },
                        {
                          "columnId": "status",
                          "value": "Active"
                        }
                      ]
                    },
                    {
                      "id": "10000042",
                      "name": "Morgan, Alex",
                      "eid": "10000042",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alex"
                        },
                        {
                          "columnId": "eid",
                          "value": "10000042"
                        },
                        {
                          "columnId": "department",
                          "value": "Housing Operations"
                        },
                        {
                          "columnId": "status",
                          "value": "Active"
                        }
                      ]
                    },
                    {
                      "id": "10000077",
                      "name": "Morgan, Alexis",
                      "eid": "10000077",
                      "cells": [
                        {
                          "columnId": "name",
                          "value": "Morgan, Alexis"
                        },
                        {
                          "columnId": "eid",
                          "value": "10000077"
                        },
                        {
                          "columnId": "department",
                          "value": "HDH Catering"
                        },
                        {
                          "columnId": "status",
                          "value": "On leave",
                          "tone": "attention"
                        }
                      ]
                    }
                  ],
                  "typed": {
                    "label": "Enter employee ID",
                    "placeholder": "8 digits",
                    "pattern": "^\\d{8}$"
                  }
                }
              }
            },
            {
              "id": "cancel-run",
              "label": "Cancel run",
              "hint": "Stop this run. Nothing more is written.",
              "send": {
                "via": "row-action",
                "actionKey": "cancel"
              }
            }
          ]
        }
      }
    }
  },
] as const satisfies readonly LogDecisionExample[];
