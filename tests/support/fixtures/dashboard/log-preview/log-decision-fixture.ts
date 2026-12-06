import type { LogEntry } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";
import { logFailureLookupExamples } from "./log-failure-lookup-examples.js";
import { logFailureExamples } from "./log-failure-examples.js";
import { logFailureResolutionExamples } from "./log-failure-resolution-examples.js";
import { logReviewExamples } from "./log-review-examples.js";
import { logReviewResolutionExamples } from "./log-review-resolution-examples.js";
import { logDisplayExamples } from "./log-display-examples.js";

export const logDecisionExamples = [
  {
    "id": "parked",
    "label": "Uncertain submission",
    "category": "Write parked",
    "entry": {
      "id": "parked",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Did the termination save in UCPath?",
        "state": "parked",
        "answerNoun": "Transaction",
        "message": "Clicked Save and Submit, but no confirmation returned.",
        "caution": "The result is unknown. Check UCPath before continuing.",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-form.svg",
            "alt": "Form after Submit",
            "time": "09:32:38",
            "width": 850,
            "height": 1050,
            "label": "Form after Submit",
            "kind": "form",
            "system": "UCPath"
          }
        ],
        "footer": "Alex Morgan · DEMO-1042",
        "served": {
          "type": "write-parked",
          "title": "Did the termination save in UCPath?",
          "context": "Submit did not confirm. Check Smart HR Transactions for DEMO-1042.",
          "choiceLabel": "Answer",
          "options": [
            {
              "id": "check-again",
              "label": "Check again",
              "hint": "Reads Smart HR Transactions again; files nothing.",
              "send": {
                "via": "action",
                "actionKey": "check-parked-write"
              }
            },
            {
              "id": "saved",
              "label": "Saved in UCPath",
              "hint": "Relay checks this number, then the run continues.",
              "send": {
                "via": "action",
                "actionKey": "recheck-write"
              },
              "recommended": true,
              "input": {
                "kind": "text",
                "label": "Transaction number",
                "placeholder": "T00000000",
                "pattern": "^T\\d+$"
              }
            },
            {
              "id": "not-saved",
              "label": "Not saved, file it again",
              "hint": "Relay files the termination once more.",
              "send": {
                "via": "action",
                "actionKey": "resolve-write-absent"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "parked-read-back",
    "label": "Saved, read-back failed",
    "category": "Write parked",
    "entry": {
      "id": "parked-read-back",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Termination saved, but the read-back failed",
        "state": "parked",
        "answerNoun": "Transaction",
        "message": "UCPath accepted the submit, but Relay could not read its status.",
        "caution": "The result is unknown. Check UCPath before continuing.",
        "screenshots": [
          {
            "src": "/logs-preview/ucpath-form.svg",
            "alt": "Form after Submit",
            "time": "09:32:38",
            "width": 850,
            "height": 1050,
            "label": "Form after Submit",
            "kind": "form",
            "system": "UCPath"
          }
        ],
        "footer": "Alex Morgan · DEMO-1042",
        "served": {
          "type": "read-back-failed",
          "title": "Termination saved, but the read-back failed",
          "context": "UCPath accepted the submit, but Relay could not read its status. Check Smart HR Transactions for DEMO-1042.",
          "choiceLabel": "Next step",
          "options": [
            {
              "id": "check-again",
              "label": "Check again",
              "hint": "Reads Smart HR Transactions again; files nothing.",
              "send": {
                "via": "action",
                "actionKey": "check-parked-write"
              },
              "recommended": true
            },
            {
              "id": "saved",
              "label": "Checked by hand, continue",
              "hint": "Relay checks this number, then the run continues.",
              "send": {
                "via": "action",
                "actionKey": "recheck-write"
              },
              "input": {
                "kind": "text",
                "label": "Transaction number",
                "placeholder": "T00000000",
                "pattern": "^T\\d+$"
              }
            },
            {
              "id": "not-saved",
              "label": "Withdrawn in UCPath, file again",
              "hint": "Relay checks the system before filing again.",
              "send": {
                "via": "action",
                "actionKey": "resolve-write-absent"
              }
            },
            {
              "id": "mark-as-failed",
              "label": "Mark as failed",
              "hint": "Ends the run and files nothing.",
              "send": {
                "via": "action",
                "actionKey": "fail-read-back"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "parked-kuali",
    "label": "Kuali save not confirmed",
    "category": "Write parked",
    "entry": {
      "id": "parked-kuali",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Did the separation document save in Kuali?",
        "state": "parked",
        "message": "Clicked Save, but no confirmation returned.",
        "footer": "No further submission while held",
        "served": {
          "type": "write-unknown",
          "title": "Did the separation document save in Kuali?",
          "context": "Save did not confirm. Check document SIM-48216 in Kuali.",
          "choiceLabel": "Answer",
          "options": [
            {
              "id": "saved",
              "label": "Saved in Kuali",
              "hint": "Relay checks Kuali, then the run continues.",
              "send": {
                "via": "action",
                "actionKey": "recheck-write"
              },
              "recommended": true
            },
            {
              "id": "not-saved",
              "label": "Not saved, save it again",
              "hint": "Relay saves the document once more.",
              "send": {
                "via": "action",
                "actionKey": "resolve-write-absent"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "write-present",
    "label": "Submitted · run continued",
    "category": "Write parked",
    "entry": {
      "id": "write-present",
      "kind": "note",
      "time": "09:51:04",
      "message": "Termination confirmed. Transaction SIM-042 is present. Continued to Finalize Kuali document.",
      "tone": "positive"
    }
  },
  {
    "id": "write-absent",
    "label": "Not submitted · retry offered",
    "category": "Write parked",
    "entry": {
      "id": "write-absent",
      "kind": "decision",
      "time": "09:51:04",
      "decision": {
        "title": "Termination not submitted",
        "state": "resolved",
        "message": "No matching termination was found. The transaction can be retried.",
        "footer": "Alex Morgan · DEMO-1042",
        "served": {
          "type": "paused",
          "title": "Termination not submitted",
          "options": [
            {
              "id": "write-absent-0",
              "label": "Retry termination",
              "hint": "Continued to File termination.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "write-absent-0"
              }
            }
          ]
        }
      }
    }
  },
  {
    "id": "park-unavailable",
    "label": "Result still unknown",
    "category": "Write parked",
    "entry": {
      "id": "park-unavailable",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Termination result unavailable",
        "state": "parked",
        "message": "UCPath could not be checked. The result is still unknown.",
        "footer": "Run remains held",
        "served": {
          "type": "write-parked",
          "title": "Termination result unavailable",
          "options": [
            {
              "id": "park-unavailable-0",
              "label": "Check again",
              "hint": "The record is still unavailable. The run remains held.",
              "send": {
                "via": "action",
                "actionKey": "park-unavailable-0"
              }
            }
          ]
        }
      }
    }
  },
  ...logFailureLookupExamples,
  ...logFailureExamples,
  ...logFailureResolutionExamples,
  ...logReviewExamples,
  ...logReviewResolutionExamples,
  ...logDisplayExamples,
] as const satisfies readonly Readonly<{ id: string; label: string; category: string; entry: LogEntry }>[];
