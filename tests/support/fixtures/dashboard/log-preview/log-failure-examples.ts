import type { LogDecision } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import type { LogEntry, LogScreenshot } from "../../../../../src/dashboard/surfaces/run-detail/logs/log-feed-model.js";

export type LogDecisionExample = Readonly<{ id: string; label: string; category: string; entry: LogEntry }>;

export const failureBrowserScreenshots = [
  {
    "src": "/logs-preview/ucpath-failure.svg",
    "alt": "Failed action",
    "time": "09:32:39",
    "width": 850,
    "height": 1050,
    "label": "Failed action",
    "kind": "browser",
    "system": "UCPath"
  },
  {
    "src": "/logs-preview/kuali-request.svg",
    "alt": "Last browser view",
    "time": "09:32:39",
    "width": 850,
    "height": 300,
    "label": "Last browser view",
    "kind": "browser",
    "system": "Kuali"
  },
  {
    "src": "/logs-preview/kronos-timecard.svg",
    "alt": "Last browser view",
    "time": "09:32:39",
    "width": 850,
    "height": 300,
    "label": "Last browser view",
    "kind": "browser",
    "system": "Kronos"
  }
] as const satisfies readonly LogScreenshot[];

export const kualiFailureScreenshots = [
  {
    "src": "/logs-preview/ucpath-job.svg",
    "alt": "Last browser view",
    "time": "09:32:39",
    "width": 850,
    "height": 300,
    "label": "Last browser view",
    "kind": "browser",
    "system": "UCPath"
  },
  {
    "src": "/logs-preview/kuali-form.svg",
    "alt": "Failed action",
    "time": "09:32:39",
    "width": 850,
    "height": 1150,
    "label": "Failed action",
    "kind": "browser",
    "system": "Kuali"
  },
  {
    "src": "/logs-preview/kronos-timecard.svg",
    "alt": "Last browser view",
    "time": "09:32:39",
    "width": 850,
    "height": 300,
    "label": "Last browser view",
    "kind": "browser",
    "system": "Kronos"
  }
] as const satisfies readonly LogScreenshot[];

const failedAfterWriteDecision = {
  "type": "failed-after-write",
  "title": "A step failed after a write",
  "choiceLabel": "Next step",
  "options": [
    {
      "id": "mark-as-failed",
      "label": "Mark as failed",
      "hint": "Ends this person's run as failed; files nothing.",
      "send": {
        "via": "command",
        "family": "failure-resolution",
        "type": "annotate-failure"
      },
      "recommended": true
    }
  ]
} as const satisfies NonNullable<LogDecision["served"]>;

export const logFailureExamples = [
  {
    "id": "failure-prepared",
    "label": "Filling a required field failed",
    "category": "Failures",
    "entry": {
      "id": "failure-prepared",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "The date field could not be filled.",
        "attemptedAction": "enter last day worked",
        "lastCompleted": "Employee and employment record confirmed",
        "field": {
          "label": "Last day worked",
          "value": "09/25/2026",
          "outcome": "Not entered"
        },
        "screenshots": failureBrowserScreenshots,
        "footer": "Not submitted",
        "served": {
          "type": "failed-retryable",
          "title": "File termination",
          "options": [
            {
              "id": "failure-prepared-0",
              "label": "Correct date",
              "hint": "Continued from the held step.",
              "recommended": true,
              "send": {
                "via": "action",
                "actionKey": "failure-prepared-0"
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
    "id": "failure-attempting",
    "label": "Submit response lost",
    "category": "Failures",
    "entry": {
      "id": "failure-attempting",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "File termination",
        "state": "failed",
        "message": "UCPath disconnected before returning a result.",
        "attemptedAction": "click Save and Submit",
        "lastCompleted": "Required fields filled",
        "screenshots": failureBrowserScreenshots,
        "footer": "Result unknown · do not submit again",
        "served": {
          "type": "failed-retryable",
          "title": "A step failed",
          "choiceLabel": "Next step",
          "options": [
          ]
        }
      }
    }
  },
  {
    "id": "failure-committed",
    "label": "Read-back failed after Submit",
    "category": "Failures",
    "entry": {
      "id": "failure-committed",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Verify termination",
        "state": "failed",
        "message": "The transaction page could not be opened.",
        "attemptedAction": "read submitted transaction SIM-042",
        "screenshots": failureBrowserScreenshots,
        "footer": "Submitted · do not submit again",
        "served": failedAfterWriteDecision
      }
    }
  },
  {
    "id": "failure-verified",
    "label": "Later Kuali step failed",
    "category": "Failures",
    "entry": {
      "id": "failure-verified",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Finalize Kuali document",
        "state": "failed",
        "message": "The comments field could not be found.",
        "attemptedAction": "fill timekeeper comments",
        "lastCompleted": "UCPath termination verified",
        "screenshots": kualiFailureScreenshots,
        "footer": "UCPath termination already verified",
        "served": failedAfterWriteDecision
      }
    }
  },
  {
    "id": "failure-unknown",
    "label": "Write state missing",
    "category": "Failures",
    "entry": {
      "id": "failure-unknown",
      "kind": "decision",
      "time": "09:32:39",
      "decision": {
        "title": "Verify termination",
        "state": "failed",
        "message": "No reliable submission result is available.",
        "attemptedAction": "read transaction state",
        "screenshots": failureBrowserScreenshots,
        "footer": "Result unknown · do not submit again",
        "served": {
          "type": "failed-retryable",
          "title": "A step failed",
          "choiceLabel": "Next step",
          "options": [
          ]
        }
      }
    }
  },
] as const satisfies readonly LogDecisionExample[];
