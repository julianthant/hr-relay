import type { z } from "zod";
import type { BrowserSystemIdSchema } from "../../rules/identity/ids.js";
import type { QueueStatusSchema } from "./projection.js";

type QueueStatus = z.infer<typeof QueueStatusSchema>;

type DisplayStatus =
  | "queued"
  | "running"
  | "cancelling"
  | "waiting"
  | "parked"
  | "verifiedDone"
  | "doneWarnings"
  | "failed"
  | "interrupted"
  | "cancelled";

export const DISPLAY_STATUS_LABELS: Readonly<Record<DisplayStatus, string>> = Object.freeze({
  queued: "Queued",
  running: "Running",
  cancelling: "Cancelling",
  waiting: "Review",
  parked: "Write parked",
  verifiedDone: "Done",
  doneWarnings: "Done",
  failed: "Failed",
  interrupted: "Interrupted",
  cancelled: "Cancelled",
});

const WIRE_TO_QUEUE_DISPLAY: Readonly<Record<QueueStatus, DisplayStatus>> = Object.freeze({
  queued: "queued",
  running: "running",
  cancelling: "cancelling",
  blocked: "parked",
  "awaiting-approval": "waiting",
  done: "verifiedDone",
  failed: "failed",
  interrupted: "interrupted",
  cancelled: "cancelled",
  partial: "doneWarnings",
});

export function queueDisplayOf(status: QueueStatus): DisplayStatus {
  return WIRE_TO_QUEUE_DISPLAY[status];
}

export function displayStatusProseLabelOf(status: QueueStatus): string {
  switch (queueDisplayOf(status)) {
    case "queued": return "queued";
    case "running": return "running";
    case "cancelling": return "cancelling";
    case "waiting": return "waiting on you";
    case "parked": return "write parked";
    case "verifiedDone": return "done";
    case "doneWarnings": return "done with warnings";
    case "failed": return "failed";
    case "interrupted": return "interrupted";
    case "cancelled": return "cancelled";
  }
}

export const SYSTEM_NAME: Readonly<Record<z.infer<typeof BrowserSystemIdSchema>, string>> = Object.freeze({
  ucpath: "UCPath", crm: "CRM", onbase: "OnBase", kuali: "Kuali", servicenow: "ServiceNow", i9: "I-9",
  "new-kronos": "Kronos", "old-kronos": "Kronos", sharepoint: "SharePoint",
});

export const SKIP_DETAILS = {
  "condition-false": "Not needed for this run",
  "branch-not-selected": "Another path was selected",
  "operator-asserted": "Manual values",
  "step-omitted": "Done outside Relay",
} as const;
