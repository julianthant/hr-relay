import type { ActivitySuccessfulTiming } from "../../../models/dashboard/activity-population.js";
import type { ActivityWorkflowTotal } from "../../../models/dashboard/activity.js";

type TimingRow = { workflowId: string; status: string; parentRunId: string | null; durationMs: number | null };

export function collectSuccessfulActivityTiming() {
  const timing = new Map<string, ActivitySuccessfulTiming>();
  const read = (workflowId: string): ActivitySuccessfulTiming =>
    timing.get(workflowId) ?? { workflowId, measured: 0, unmeasured: 0, totalMs: null };
  return { read, observe(row: TimingRow) {
    if (row.status !== "done" || row.parentRunId !== null) return;
    const totals = read(row.workflowId);
    if (row.durationMs === null) totals.unmeasured++;
    else {
      totals.measured++;
      totals.totalMs = (totals.totalMs ?? 0) + row.durationMs;
    }
    timing.set(row.workflowId, totals);
  } };
}

export function activityTypicalTime(timing: ActivitySuccessfulTiming): ActivityWorkflowTotal["typicalTime"] {
  return { measure: "successful-root-run-mean", measuredRuns: timing.measured, unmeasuredRuns: timing.unmeasured,
    meanMs: timing.totalMs === null
      ? { state: "absent", reason: "no successful root run in range carries a duration" }
      : { state: "present", value: timing.totalMs / timing.measured } };
}
