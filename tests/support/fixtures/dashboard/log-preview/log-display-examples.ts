import { failureBrowserScreenshots, type LogDecisionExample } from "./log-failure-examples.js";

export const logDisplayExamples = [
  {
    "id": "authority-changed",
    "label": "Record changed during review",
    "category": "Other states",
    "entry": {
      "id": "authority-changed",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Employee record changed",
        "state": "held",
        "message": "The record changed while you reviewed it. Your selection is preserved.",
        "footer": "Run remains held",
        "served": {
          "type": "paused",
          "title": "Employee record changed",
          "options": [
            {
              "id": "authority-changed-0",
              "label": "Reload record",
              "hint": "The updated employee record is ready for review.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "authority-changed-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "transport-unknown",
    "label": "Continuation response uncertain",
    "category": "Other states",
    "entry": {
      "id": "transport-unknown",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Continuation not confirmed",
        "state": "unconfirmed",
        "message": "No response was received. Check the run before sending another decision.",
        "footer": "",
        "served": {
          "type": "write-unknown",
          "title": "Continuation not confirmed",
          "options": [
            {
              "id": "transport-unknown-0",
              "label": "Refresh run",
              "hint": "Continuation is still unconfirmed. The run remains held.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "transport-unknown-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "warning",
    "label": "Completed with warning",
    "category": "Other states",
    "entry": {
      "id": "warning",
      "kind": "note",
      "time": "09:33:36",
      "message": "Separation completed. Optional contact information was not supplied."
    }
  },
  {
    "id": "cancelled",
    "label": "Cancelled action",
    "category": "Other states",
    "entry": {
      "id": "cancelled",
      "kind": "note",
      "time": "09:31:24",
      "message": "Run cancelled. Stopped after Read Workforce Job Summary. No write attempted."
    }
  },
  {
    "id": "loading",
    "label": "Loading",
    "category": "Other states",
    "entry": {
      "id": "loading",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Loading employee record",
        "state": "loading"
      }
    }
  },
  {
    "id": "screenshot-unavailable",
    "label": "Screenshot unavailable",
    "category": "Other states",
    "entry": {
      "id": "screenshot-unavailable",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "Last action · Click Save and Submit",
        "footer": "Result unknown · run held",
        "served": {
          "type": "failed-retryable",
          "title": "File termination",
          "options": [
            {
              "id": "screenshot-unavailable-0",
              "label": "Refresh",
              "hint": "The retained result is still unavailable. The run remains held.",
              "send": {
                "via": "action",
                "actionKey": "screenshot-unavailable-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "screenshot-fields",
    "label": "Filled fields",
    "category": "Screenshots",
    "entry": {
      "id": "screenshot-fields",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Fill employment information",
        "state": "recorded",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-employment.svg",
            "alt": "All filled fields",
            "time": "09:32:32",
            "width": 850,
            "height": 390,
            "label": "All filled fields",
            "kind": "fields",
            "system": "UCPath"
          }
        ]
      }
    }
  },
  {
    "id": "screenshot-form",
    "label": "Tall form · scroll at readable width",
    "category": "Screenshots",
    "entry": {
      "id": "screenshot-form",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Save and Submit",
        "state": "recorded",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-form.svg",
            "alt": "Complete transaction form",
            "time": "09:32:38",
            "width": 850,
            "height": 1050,
            "label": "Complete transaction form",
            "kind": "form",
            "system": "UCPath"
          }
        ]
      }
    }
  },
  {
    "id": "screenshot-forms",
    "label": "Multiple forms · switch in the viewer",
    "category": "Screenshots",
    "entry": {
      "id": "screenshot-forms",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Compare captured forms",
        "state": "recorded",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-form.svg",
            "alt": "Termination form",
            "time": "09:32:38",
            "width": 850,
            "height": 1050,
            "label": "Termination form",
            "kind": "form",
            "system": "UCPath"
          },
          {
            "src": "/logs-preview/kuali-form.svg",
            "alt": "Separation request",
            "time": "09:33:29",
            "width": 850,
            "height": 1150,
            "label": "Separation request",
            "kind": "form",
            "system": "Kuali"
          }
        ]
      }
    }
  },
  {
    "id": "screenshot-browsers",
    "label": "All browsers at failure",
    "category": "Screenshots",
    "entry": {
      "id": "screenshot-browsers",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "Last action · Click Save and Submit",
        "screenshots": failureBrowserScreenshots
      }
    }
  },
  {
    "id": "screenshot-person",
    "label": "Identity check · person record",
    "category": "Screenshots",
    "entry": {
      "id": "screenshot-person",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Is this the right person?",
        "state": "review",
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
        "footer": "Alex Morgan · DEMO-1042",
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
                "actionKey": "screenshot-person-approve"
              },
              "recommended": true
            }
          ]
        }
      }
    }
  },
] as const satisfies readonly LogDecisionExample[];
