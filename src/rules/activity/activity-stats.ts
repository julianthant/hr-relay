import type { z } from "zod";
import {
  ACTIVITY_MEDIAN_ABSENT_REASON,
  type ActivityReportWire,
  type ActivityWorkflowRegistrationSchema,
} from "../../models/dashboard/activity.js";
import { UNAVAILABLE_WORKFLOW_LABEL, type QueueStatusSchema } from "../../models/dashboard/projection.js";
import { displayStatusProseLabelOf } from "../../models/dashboard/status-vocabulary.js";

export function activityMedian(samples: readonly number[]): {
  measuredRuns: number;
  medianMs: { state: "present"; value: number } | { state: "absent"; reason: string };
} {
  if (samples.length === 0) return { measuredRuns: 0, medianMs: { state: "absent", reason: ACTIVITY_MEDIAN_ABSENT_REASON } };
  const sorted = [...samples].sort((left, right) => left - right);
  const value = sorted[Math.floor((sorted.length - 1) / 2)];
  if (value === undefined || !Number.isInteger(value) || value < 0) throw new Error("activity-median-invalid");
  return { measuredRuns: samples.length, medianMs: { state: "present", value } };
}

/**
 * Analytics outcome for one queue status.
 * `done` and `failed` are those statuses.
 * `attention` is a run waiting on the operator or ended partial or unknown:
 * `awaiting-approval` (parked gate), `partial`, and `blocked` except a still-queued run waiting on a child.
 * A blocked parked write is waiting on the operator. A blocked terminal run is interrupted, which has no done, failed, or cancelled settlement.
 * `queued`, `running`, `cancelling`, and `cancelled` (cancelled, discarded, superseded) stay outside the split.
 */
export function activityOutcomeClass(status: z.infer<typeof QueueStatusSchema>, lifecycleState: string): "done" | "failed" | "attention" | undefined {
  switch (status) {
    case "done": return "done";
    case "failed": return "failed";
    case "awaiting-approval":
    case "partial": return "attention";
    case "blocked": return lifecycleState === "queued" ? undefined : "attention";
    default: return undefined;
  }
}

export function activityWorkflowLabel(registration: z.infer<typeof ActivityWorkflowRegistrationSchema> | undefined): string {
  return registration?.state === "registered" ? registration.label : UNAVAILABLE_WORKFLOW_LABEL;
}

/** One status bucket's count off the served payload; an absent bucket is zero. */
export function activityStatusRuns(
  report: ActivityReportWire,
  status: z.infer<typeof QueueStatusSchema>,
): number {
  return report.statuses.find((entry) => entry.status === status)?.runs ?? 0;
}

/** Panel and CSV share one rounded rate over the terminal denominator. */
export function activityErrorRatePercent(report: ActivityReportWire): number {
  if (report.terminalRuns === 0) return 0;
  return Math.round((activityStatusRuns(report, "failed") / report.terminalRuns) * 1000) / 10;
}

/** The rules this report was counted by, as sentences derived from the payload itself, living in the browser-safe contract so the panel's popover and the CSV export read the identical words. */
export function activityReportCaveats(report: ActivityReportWire): readonly string[] {
  const openRuns = report.inFlightRuns;
  const runWord = openRuns === 1 ? "1 run is" : `${String(openRuns)} runs are`;
  return Object.freeze([
    `This report covers runs that started between ${report.from} and ${report.to} inclusive. `
    + "Both bounds were named by whoever asked for it; nothing here defaults a window.",
    "Error rate counts only runs that reached a terminal state. Anything "
    + `${displayStatusProseLabelOf("queued")}, ${displayStatusProseLabelOf("running")}, `
    + `${displayStatusProseLabelOf("awaiting-approval")} or ${displayStatusProseLabelOf("blocked")} is excluded `
    + "and reported separately as still open, so a busy span cannot read "
    + "as a finished one.",
    `${runWord} still open in this span, and that work is represented in no total on this page except its own.`,
    "Run totals use the validated summary snapshot shared by Activity and its exports. Archived "
    + "runs are excluded by that authority.",
    "A finished run's warnings come from its evidence receipt. A run with no derived receipt is "
    + "counted as UNREAD in its own column rather than as read back — the report says how many it "
    + "could not check instead of reporting them as clean.",
    report.people.state === "present"
      ? `Distinct people deduplicates ${String(report.people.evidenceRows)} current Separations run/member rows using `
        + "validated identities from the canonical result schema. Only the aggregate count crosses this wire."
      : `Distinct people is unavailable: ${report.people.reason}. This absence is not zero; a full identifier, `
        + "last-four suffix, item id, row title or receipt digest is never substituted for validated canonical identity.",
    "The Who column samples up to five runs per open state and names them only where the day on "
    + "screen holds the row; every other run in a state is named by its id. The count beside it is "
    + "the whole bucket, never the sample.",
      // The seam, stated where the reader is: the ledger block is the one
    // total on this artifact that does not come from the run projection.
    "The write-ledger block is a SECOND authority, reported beside these totals and never derived "
    + "from them. Confirmed entries survive Archive transfer and remain until explicit owner deletion. "
    + "They can appear here after their runs have left the live surfaces.",
  ]);
}
