import type { ActivitySuccessfulTiming, ActivityWorkflowTotal } from "../../../models/dashboard/activity.js";
import type { TimelineEventRecord } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";

export type ActivityTimingSource = Readonly<{
  runTimingRows(runIds: readonly string[]): readonly TimelineEventRecord[];
}>;

function timingEvent(payload: TimelineEventRecord["payload"]) {
  if (payload.kind !== "span") throw new Error("activity-timing-record-kind-invalid");
  const event = payload.event;
  if (event.t !== "run.queued" && (event.t !== "span.ended" || event.kind !== "run")) {
    throw new Error("activity-timing-span-kind-invalid");
  }
  return event;
}

function elapsedTimes(queued: Map<string, number>, ended: Map<string, number>) {
  const durations = new Map<string, number>();
  for (const [runId, start] of queued) {
    const end = ended.get(runId);
    if (end !== undefined && end >= start) durations.set(runId, end - start);
  }
  return durations;
}

export function readActivityDurations(source: ActivityTimingSource, runs: readonly RunRecord[]): ReadonlyMap<string, number> {
  const terminals = new Map(runs.flatMap(run => run.lifecycle.state === "terminal"
    ? [[run.envelope.runId, { envelope: run.envelope, outcome: run.lifecycle.outcome, endedAt: Date.parse(run.lifecycle.endedAt) }] as const] : []));
  const queued = new Map<string, number>();
  const ended = new Map<string, number>();
  for (const { payload } of source.runTimingRows([...terminals.keys()])) {
    const event = timingEvent(payload);
    const terminal = terminals.get(RunIdSchema.parse(event.runId));
    if (terminal === undefined || event.workflow !== terminal.envelope.workflow || event.traceId !== terminal.envelope.traceId
      || event.attempt > terminal.envelope.attempt) throw new Error("activity-timing-run-identity-mismatch");
    const at = Date.parse(event.ts);
    if (event.t === "run.queued" && at === Date.parse(terminal.envelope.enqueuedAt)) queued.set(event.runId, at);
    if (event.t === "span.ended" && event.attempt === terminal.envelope.attempt && event.outcome === terminal.outcome && at === terminal.endedAt) {
      ended.set(event.runId, at);
    }
  }
  return elapsedTimes(queued, ended);
}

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
