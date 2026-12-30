import type { RunDetailWire } from "../../models/dashboard/run-detail.js";
import type { LogTimelineStage, LogTimelineSubstep } from "../surfaces/run-detail/logs/log-timeline-model.js";
import { requireNative } from "./run-log-identity.js";

type RunPosition = Pick<RunDetailWire, "header" | "outcome" | "timeline">;

const isOpen = (step: LogTimelineSubstep): boolean => step.state === "pending" || step.state === "active";
const hasRecord = (step: LogTimelineSubstep): boolean => !isOpen(step) || step.durationLabel !== undefined;
const recordLabel = (recorded: boolean): string => recorded ? "Partly recorded" : "Not recorded";
const waitsOnChildRuns = (stage: LogTimelineStage): boolean => stage.substeps.every(step => step.state === "pending");

function newestStageIndex(stages: readonly LogTimelineStage[], { header, timeline }: RunPosition): number {
  const newest = timeline.events.filter(event => requireNative(event.native).attempt === header.attempt)
    .toSorted((left, right) => requireNative(left.native).order - requireNative(right.native).order).at(-1);
  return stages.findIndex(stage => stage.id === newest?.categoryKey);
}

function passedStage(stage: LogTimelineStage): LogTimelineStage {
  return { ...stage, state: "unrecorded", statusLabel: recordLabel(stage.substeps.some(hasRecord)),
    substeps: stage.substeps.map((step): LogTimelineSubstep => isOpen(step)
      ? { ...step, state: "unrecorded", statusLabel: recordLabel(hasRecord(step)) } : step) };
}

export function passedStages(stages: readonly LogTimelineStage[], run: RunPosition): readonly LogTimelineStage[] {
  if (run.outcome.state === "terminal") return stages;
  const newest = newestStageIndex(stages, run);
  return stages.map((stage, index) => index < newest && stage.state === "active" && !waitsOnChildRuns(stage) ? passedStage(stage) : stage);
}
