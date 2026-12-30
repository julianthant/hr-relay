import { createContext } from "react";
import { isTerminalQueueStatus, type QueueSurfaceWire, type StepInterruptWire } from "../../../../models/dashboard/projection.js";
import { stepInterruptLabel } from "../../shared/status/status-model.js";

export const LiveLogContext = createContext(false);

export type LogTimelineState = "completed" | "active" | "waiting" | "parked" | "interrupted" | "cancelling" | "failed" | "pending" | "skipped" | "cancelled";

export function inProgress(state: LogTimelineState) {
  return state === "active" || state === "cancelling";
}

export type LogTimelineSubstep = Readonly<{
  id: string;
  label: string;
  state: LogTimelineState;
  durationLabel?: string;
  statusLabel?: string;
}>;

export type LogTimelineStage = Readonly<{
  id: string;
  label: string;
  state: LogTimelineState;
  time?: string;
  durationLabel?: string;
  stepId?: string;
  statusLabel?: string;
  system?: string;
  duoWait?: Readonly<{ since: string; nowIso: string }>;
  substeps: readonly LogTimelineSubstep[];
}>;

const PARKED_DECISIONS: readonly string[] = ["write-parked", "write-unknown"];

export function runStatusTimeline(timeline: readonly LogTimelineStage[], status: string, decisionType: string | undefined): readonly LogTimelineStage[] {
  const current = (stage: LogTimelineStage) => stage.state === "waiting" || stage.state === "active" || stage.state === "failed";
  if (status === "cancelling") return timeline.map((stage): LogTimelineStage => stage.state === "active" ? { ...stage, state: "cancelling" } : stage);
  if (status === "awaiting-approval") return timeline.map((stage): LogTimelineStage => stage.state === "active" ? { ...stage, state: "pending" } : stage);
  if (status === "interrupted") return timeline.map((stage): LogTimelineStage => current(stage) ? { ...stage, state: "interrupted" } : stage);
  if (status === "blocked" && decisionType !== undefined && PARKED_DECISIONS.includes(decisionType)) return timeline.map((stage): LogTimelineStage => current(stage) ? { ...stage, state: "parked" } : stage);
  return timeline;
}

export function pauseTimeline(timeline: readonly LogTimelineStage[], state: "running" | "pause-pending" | "paused" | "unavailable" | undefined, interrupt?: StepInterruptWire): readonly LogTimelineStage[] {
  if (state !== "paused" && state !== "pause-pending") return timeline;
  const active = timeline.findIndex(stage => stage.state === "active");
  const index = active >= 0 ? active : state === "paused" ? timeline.findLastIndex(stage => stage.state === "completed" || stage.state === "cancelled") : -1;
  const statusLabel = state === "paused" ? "Paused" : stepInterruptLabel(interrupt);
  return timeline.map((stage, position) => position !== index ? stage : { ...stage,
    state: state === "paused" && stage.state !== "completed" ? "waiting" : stage.state,
    ...(statusLabel === undefined ? {} : { statusLabel }) });
}

export function loadingTimeline({ pipeline, status, operatorWait }: Pick<QueueSurfaceWire, "pipeline" | "status" | "operatorWait">) {
  if (pipeline.length === 0) return undefined;
  const namesUpcoming = status === "running" || operatorWait.state === "present" || (isTerminalQueueStatus(status) && status !== "interrupted");
  return {
    stepIds: pipeline.map(({ id }) => id),
    statusLine: pipeline.some(({ state, durationSec }) => state === "done" ? durationSec !== undefined : state !== "pending" || namesUpcoming),
  };
}

export const LOG_TIMELINE_STYLES: Readonly<Record<LogTimelineState, { label: string; color: string; bar: string }>> = {
  completed: { label: "Done", color: "text-ui-positive", bar: "bg-ui-positive" },
  active: { label: "In progress", color: "text-ui-info", bar: "bg-ui-info" },
  waiting: { label: "Waiting", color: "text-ui-warning", bar: "bg-[repeating-linear-gradient(45deg,var(--ui-warning)_0_4px,var(--ui-fill)_4px_8px)]" },
  parked: { label: "Parked", color: "text-ui-warning", bar: "border border-dashed border-ui-warning bg-ui-table" },
  interrupted: { label: "Interrupted", color: "text-ui-warning", bar: "border border-ui-warning bg-ui-table" },
  cancelling: { label: "Cancelling", color: "text-ui-muted", bar: "bg-ui-stroke-control" },
  failed: { label: "Failed", color: "text-ui-danger", bar: "bg-ui-danger" },
  pending: { label: "Upcoming", color: "text-ui-muted", bar: "border border-ui-stroke-control bg-ui-table" },
  skipped: { label: "Skipped", color: "text-ui-muted", bar: "border border-dashed border-ui-stroke-control bg-ui-table" },
  cancelled: { label: "Cancelled", color: "text-ui-muted", bar: "border border-ui-stroke-control bg-ui-table" },
};
